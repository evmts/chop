import ChopCert.Machine

/-! Path-exploring bound analysis. It never samples inputs: an unknown branch condition
is followed both ways, and anything it cannot track exactly is an error, not a guess. -/
namespace ChopCert

inductive AVal
  | top
  | const (w : Word)
  /-- The first calldata word, which carries the function selector. -/
  | word0

structure AState where
  pc : Nat
  stack : List AVal
  msize : Nat
  /-- Contents of memory 0x40..0x60, Solidity's free-memory pointer. -/
  ptr : AVal

inductive AStep
  | halt (cost : Nat) (reverts : Bool)
  | next (cost : Nat) (a : AState)
  | fork (cost : Nat) (a₁ a₂ : AState)

def consts : List AVal → Option (List Word)
  | [] => some []
  | .const w :: r => (consts r).map (w :: ·)
  | _ :: _ => none

def lift (f : List Word → Word) (args : List AVal) : AVal :=
  match consts args with
  | some ws => .const (f ws)
  | none => .top

def absShr (sel : Option Word) : AVal → AVal → AVal
  | .const n, .const a => .const (shiftRight n a)
  | .const n, .word0 =>
    match sel with
    | some s => if n = 224 then .const s else .top
    | none => .top
  | _, _ => .top

def storePtr (ptr : AVal) (off : Nat) (v : AVal) : AVal :=
  if off = 64 then v else if off + 32 ≤ 64 ∨ 96 ≤ off then ptr else .top

def AState.go (a : AState) (cost pc : Nat) (stack : List AVal) : Except String AStep :=
  if stack.length ≤ 1024 then .ok (.next cost { a with pc, stack }) else .error "stack overflow"

def astep (c : Code) (mask : Nat) (sel : Option Word) (a : AState) : Except String AStep :=
  if a.pc < c.size then
    let next := c.next a.pc
    match decode c a.pc, a.stack with
    | .pure k cost f, st =>
      if k ≤ st.length then a.go cost next (lift f (st.take k) :: st.drop k)
      else .error "stack underflow"
    | .read _ cost, st => a.go cost next (.top :: st)
    | .calldataload, .const w :: st => a.go 3 next ((if w = 0 then .word0 else .top) :: st)
    | .calldataload, _ :: st => a.go 3 next (.top :: st)
    | .shr, n :: v :: st => a.go 3 next (absShr sel n v :: st)
    | .pop, _ :: st => a.go 2 next st
    | .dup n, st =>
      match st[n]? with
      | some v => a.go 3 next (v :: st)
      | none => .error "stack underflow"
    | .swap n, v :: st =>
      match st[n - 1]? with
      | some w => a.go 3 next (w :: st.set (n - 1) v)
      | none => .error "stack underflow"
    | .mload, .const o :: st =>
      { a with msize := grow a.msize o.toNat 32 }.go (3 + expand a.msize o.toNat 32) next
        ((if o.toNat = 64 then a.ptr else .top) :: st)
    | .mstore, .const o :: v :: st =>
      { a with msize := grow a.msize o.toNat 32, ptr := storePtr a.ptr o.toNat v }.go
        (3 + expand a.msize o.toNat 32) next st
    | .sload, _ :: st => a.go 2100 next (.top :: st)
    | .sstore, _ :: _ :: st => a.go 22100 next st
    | .keccak, .const o :: .const n :: st =>
      { a with msize := grow a.msize o.toNat n.toNat }.go
        (30 + 6 * words n.toNat + expand a.msize o.toNat n.toNat) next (.top :: st)
    | .log t, .const o :: .const n :: st =>
      if t ≤ st.length then
        { a with msize := grow a.msize o.toNat n.toNat }.go
          (375 * (t + 1) + 8 * n.toNat + expand a.msize o.toNat n.toNat) next (st.drop t)
      else .error "stack underflow"
    | .jump, .const d :: st =>
      if mask.testBit d.toNat then a.go 8 d.toNat st else .error "invalid jump destination"
    | .jumpi, .const d :: v :: st =>
      match v with
      | .const w =>
        if w = 0 then a.go 10 next st
        else if mask.testBit d.toNat then a.go 10 d.toNat st
        else .error "invalid jump destination"
      | _ =>
        if mask.testBit d.toNat then
          if st.length ≤ 1024 then
            .ok (.fork 10 { a with pc := next, stack := st } { a with pc := d.toNat, stack := st })
          else .error "stack overflow"
        else .error "invalid jump destination"
    | .jumpdest, st => a.go 1 next st
    | .stop, _ => .ok (.halt 0 false)
    | .ret, .const o :: .const n :: _ => .ok (.halt (expand a.msize o.toNat n.toNat) false)
    | .revert, .const o :: .const n :: _ => .ok (.halt (expand a.msize o.toNat n.toNat) true)
    | .unsupported, _ => .error "unsupported opcode"
    | _, _ => .error "stack underflow, or an offset, size or jump target that depends on input"
  else .ok (.halt 0 false)

structure Bound where
  /-- Most execution gas any call can use. -/
  gas : Nat
  /-- Whether some explored path ends in REVERT. `false` is a guarantee. -/
  reverts : Bool
deriving DecidableEq, Repr

def explore (c : Code) (mask : Nat) (sel : Option Word) :
    Nat → AState → Nat → Except String (Bound × Nat)
  | 0, _, _ => .error "path too long (unbounded loop?)"
  | fuel + 1, a, budget =>
    if budget = 0 then .error "too many paths (loop on input?)" else
    match astep c mask sel a with
    | .error e => .error s!"pc {a.pc}, opcode {c.byte a.pc}: {e}"
    | .ok (.halt cost rev) => .ok (⟨cost, rev⟩, budget - 1)
    | .ok (.next cost a') =>
      match explore c mask sel fuel a' (budget - 1) with
      | .error e => .error e
      | .ok (r, left) => .ok (⟨cost + r.gas, r.reverts⟩, left)
    | .ok (.fork cost a₁ a₂) =>
      match explore c mask sel fuel a₁ (budget - 1) with
      | .error e => .error e
      | .ok (r₁, left) =>
        match explore c mask sel fuel a₂ left with
        | .error e => .error e
        | .ok (r₂, left) => .ok (⟨cost + max r₁.gas r₂.gas, r₁.reverts || r₂.reverts⟩, left)

def astart : AState := { pc := 0, stack := [], msize := 0, ptr := .const 0 }

/-- Bound every call to `c`, or every call with function selector `sel`. -/
def certify (c : Code) (sel : Option Word) (depth budget : Nat) : Except String Bound :=
  match explore c (jumpMask c) sel depth astart budget with
  | .ok (r, _) => .ok r
  | .error e => .error e

/-- Decidable form, so that one contract's bound can be replayed by the Lean kernel. -/
def certifies (c : Code) (sel : Option Word) (depth budget : Nat) (b : Bound) : Bool :=
  match certify c sel depth budget with
  | .ok r => r = b
  | .error _ => false

end ChopCert
