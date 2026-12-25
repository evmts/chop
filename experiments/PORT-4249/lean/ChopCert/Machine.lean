import ChopCert.Code

/-! Executable model of one Prague message call for the supported opcodes.

Everything a contract can observe but not control (caller, calldata, storage, hash
results, warm or cold access prices) is a field of `Env` or the initial `State`, so a
theorem over all of them covers every real call within the model's assumptions. -/
namespace ChopCert

abbrev Word := BitVec 256
abbrev Mem := Nat → BitVec 8

def fromBits (n : Nat) (f : Nat → Bool) : BitVec n :=
  (BitVec.ofBoolListLE (List.ofFn fun i : Fin n => f i)).setWidth n

/-- Big-endian load: bit `i` lives in byte `31 - i / 8`. -/
def loadWord (m : Mem) (off : Nat) : Word :=
  fromBits 256 fun i => (m (off + (31 - i / 8))).getLsbD (i % 8)

def storeWord (m : Mem) (off : Nat) (v : Word) : Mem := fun i =>
  if off ≤ i ∧ i < off + 32 then v.extractLsb' (8 * (31 - (i - off))) 8 else m i

structure Env where
  /-- CALLER, CALLVALUE, CALLDATASIZE and other argument-free reads, by opcode. -/
  read : Nat → Word
  calldata : Word → Word
  hash : Mem → Nat → Nat → Word
  /-- Price paid by an SLOAD or SSTORE executed as the `n`th instruction. -/
  sloadCost : Nat → Nat
  sstoreCost : Nat → Nat
  /-- EIP-2929: at most a cold slot read. -/
  sload_le : ∀ n, sloadCost n ≤ 2100
  /-- EIP-2929 and EIP-2200: at most a cold slot set from zero. -/
  sstore_le : ∀ n, sstoreCost n ≤ 22100

structure State where
  pc : Nat
  stack : List Word
  mem : Mem
  /-- Active memory in 32-byte words. -/
  msize : Nat
  storage : Word → Word
  gas : Nat
  clock : Nat

inductive Halt
  | stop
  | ret (off size : Nat)
  | revert (off size : Nat)
  | fault
deriving DecidableEq, Repr

def Halt.isRevert : Halt → Bool
  | .revert .. => true
  | _ => false

inductive Res
  | halt (h : Halt) (s : State)
  | next (s : State)

inductive Op
  /-- Pops `arity` words, pushes a function of them. -/
  | pure (arity cost : Nat) (f : List Word → Word)
  | read (opcode cost : Nat)
  | calldataload
  | shr
  | pop
  | dup (n : Nat)
  | swap (n : Nat)
  | mload
  | mstore
  | sload
  | sstore
  | keccak
  | log (topics : Nat)
  | jump
  | jumpi
  | jumpdest
  | stop
  | ret
  | revert
  | unsupported

def bin (f : Word → Word → Word) : List Word → Word
  | [a, b] => f a b
  | _ => 0

def un (f : Word → Word) : List Word → Word
  | [a] => f a
  | _ => 0

def ofBool (b : Bool) : Word := if b then 1 else 0

def decode (c : Code) (pc : Nat) : Op :=
  let op := c.byte pc
  if 0x60 ≤ op ∧ op ≤ 0x7f then
    let w := BitVec.ofNat 256 (c.immediate pc (op - 0x5f))
    .pure 0 3 fun _ => w
  else if 0x80 ≤ op ∧ op ≤ 0x8f then .dup (op - 0x80)
  else if 0x90 ≤ op ∧ op ≤ 0x9f then .swap (op - 0x8f)
  else if 0xa0 ≤ op ∧ op ≤ 0xa4 then .log (op - 0xa0)
  else match op with
  | 0x00 => .stop
  | 0x01 => .pure 2 3 (bin (· + ·))
  | 0x02 => .pure 2 5 (bin (· * ·))
  | 0x03 => .pure 2 3 (bin (· - ·))
  | 0x04 => .pure 2 5 (bin (· / ·))
  | 0x06 => .pure 2 5 (bin fun a b => if b = 0 then 0 else a % b)
  | 0x10 => .pure 2 3 (bin fun a b => ofBool (a.ult b))
  | 0x11 => .pure 2 3 (bin fun a b => ofBool (b.ult a))
  | 0x12 => .pure 2 3 (bin fun a b => ofBool (a.slt b))
  | 0x13 => .pure 2 3 (bin fun a b => ofBool (b.slt a))
  | 0x14 => .pure 2 3 (bin fun a b => ofBool (a == b))
  | 0x15 => .pure 1 3 (un fun a => ofBool (a == 0))
  | 0x16 => .pure 2 3 (bin (· &&& ·))
  | 0x17 => .pure 2 3 (bin (· ||| ·))
  | 0x18 => .pure 2 3 (bin (· ^^^ ·))
  | 0x19 => .pure 1 3 (un (~~~ ·))
  | 0x1b => .pure 2 3 (bin fun n a => if n.toNat < 256 then a <<< n.toNat else 0)
  | 0x1c => .shr
  | 0x20 => .keccak
  | 0x30 | 0x32 | 0x33 | 0x34 | 0x36 | 0x3a | 0x3d | 0x41 | 0x42 | 0x43 | 0x46 | 0x48 => .read op 2
  | 0x35 => .calldataload
  | 0x50 => .pop
  | 0x51 => .mload
  | 0x52 => .mstore
  | 0x54 => .sload
  | 0x55 => .sstore
  | 0x56 => .jump
  | 0x57 => .jumpi
  | 0x5b => .jumpdest
  | 0x5f => .pure 0 2 fun _ => 0
  | 0xf3 => .ret
  | 0xfd => .revert
  | _ => .unsupported

def shiftRight (n a : Word) : Word := if n.toNat < 256 then a >>> n.toNat else 0

def words (bytes : Nat) : Nat := (bytes + 31) / 32

def grow (msize off size : Nat) : Nat := if size = 0 then msize else max msize (words (off + size))

def memCost (w : Nat) : Nat := 3 * w + w * w / 512

def expand (msize off size : Nat) : Nat := memCost (grow msize off size) - memCost msize

/-- Charge gas and continue, faulting on out-of-gas or a stack above 1024 words. -/
def State.go (s : State) (cost pc : Nat) (stack : List Word) : Res :=
  if cost ≤ s.gas ∧ stack.length ≤ 1024 then
    .next { s with pc, stack, gas := s.gas - cost, clock := s.clock + 1 }
  else .halt .fault s

def State.finish (s : State) (cost : Nat) (h : Halt) : Res :=
  if cost ≤ s.gas then .halt h { s with gas := s.gas - cost } else .halt .fault s

/-- One instruction. `mask` is `jumpMask c`, passed in so it is computed once. -/
def step (c : Code) (mask : Nat) (env : Env) (s : State) : Res :=
  if s.pc < c.size then
    let next := c.next s.pc
    match decode c s.pc, s.stack with
    | .pure k cost f, st =>
      if k ≤ st.length then s.go cost next (f (st.take k) :: st.drop k) else .halt .fault s
    | .read op cost, st => s.go cost next (env.read op :: st)
    | .calldataload, a :: st => s.go 3 next (env.calldata a :: st)
    | .shr, n :: a :: st => s.go 3 next (shiftRight n a :: st)
    | .pop, _ :: st => s.go 2 next st
    | .dup n, st =>
      match st[n]? with
      | some v => s.go 3 next (v :: st)
      | none => .halt .fault s
    | .swap n, a :: st =>
      match st[n - 1]? with
      | some v => s.go 3 next (v :: st.set (n - 1) a)
      | none => .halt .fault s
    | .mload, o :: st =>
      { s with msize := grow s.msize o.toNat 32 }.go (3 + expand s.msize o.toNat 32) next
        (loadWord s.mem o.toNat :: st)
    | .mstore, o :: v :: st =>
      { s with msize := grow s.msize o.toNat 32, mem := storeWord s.mem o.toNat v }.go
        (3 + expand s.msize o.toNat 32) next st
    | .sload, k :: st => s.go (env.sloadCost s.clock) next (s.storage k :: st)
    | .sstore, k :: v :: st =>
      if s.gas ≤ 2300 then .halt .fault s else
      { s with storage := fun i => if i = k then v else s.storage i }.go
        (env.sstoreCost s.clock) next st
    | .keccak, o :: n :: st =>
      { s with msize := grow s.msize o.toNat n.toNat }.go
        (30 + 6 * words n.toNat + expand s.msize o.toNat n.toNat) next
        (env.hash s.mem o.toNat n.toNat :: st)
    | .log t, o :: n :: st =>
      if t ≤ st.length then
        { s with msize := grow s.msize o.toNat n.toNat }.go
          (375 * (t + 1) + 8 * n.toNat + expand s.msize o.toNat n.toNat) next (st.drop t)
      else .halt .fault s
    | .jump, d :: st => if mask.testBit d.toNat then s.go 8 d.toNat st else .halt .fault s
    | .jumpi, d :: v :: st =>
      if v = 0 then s.go 10 next st
      else if mask.testBit d.toNat then s.go 10 d.toNat st else .halt .fault s
    | .jumpdest, st => s.go 1 next st
    | .stop, _ => .halt .stop s
    | .ret, o :: n :: _ => s.finish (expand s.msize o.toNat n.toNat) (.ret o.toNat n.toNat)
    | .revert, o :: n :: _ => s.finish (expand s.msize o.toNat n.toNat) (.revert o.toNat n.toNat)
    | _, _ => .halt .fault s
  else .halt .stop s

def run (c : Code) (mask : Nat) (env : Env) : Nat → State → Option (Halt × State)
  | 0, _ => none
  | fuel + 1, s =>
    match step c mask env s with
    | .halt h s' => some (h, s')
    | .next s' => run c mask env fuel s'

def initial (gas : Nat) (storage : Word → Word) : State :=
  { pc := 0, stack := [], mem := fun _ => 0, msize := 0, storage, gas, clock := 0 }

end ChopCert
