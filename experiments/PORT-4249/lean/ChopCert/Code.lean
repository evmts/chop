import Chop.Bytecode

/-! Bytecode as one big-endian number, and jump-destination analysis proved equal to
its declarative meaning. -/
namespace ChopCert

structure Code where
  size : Nat
  bits : Nat
deriving Repr

def Code.byte (c : Code) (pc : Nat) : Nat :=
  if pc < c.size then (c.bits >>> (8 * (c.size - 1 - pc))) % 256 else 0

/-- The `n ≤ 32` bytes after `pc`, zero padded past the end of the code. -/
def Code.immediate (c : Code) (pc n : Nat) : Nat :=
  ((c.bits <<< 264) >>> (8 * (c.size + 33 - (pc + 1 + n)))) % 2 ^ (8 * n)

def Code.next (c : Code) (pc : Nat) : Nat := Chop.nextPC pc (c.byte pc)

/-- `Reaches c a b`: decoding instructions one after another from `a` arrives at `b`. -/
inductive Reaches (c : Code) : Nat → Nat → Prop
  | refl (a) : Reaches c a a
  | step {a b} : a < c.size → Reaches c (c.next a) b → Reaches c a b

/-- A jump destination is a JUMPDEST byte that starts an instruction. -/
def ValidDest (c : Code) (d : Nat) : Prop :=
  Reaches c 0 d ∧ d < c.size ∧ c.byte d = 0x5b

def scan (c : Code) : Nat → Nat → Nat → Nat
  | 0, _, mask => mask
  | fuel + 1, pc, mask =>
    if pc < c.size then
      scan c fuel (c.next pc) (if c.byte pc = 0x5b then mask ||| (1 <<< pc) else mask)
    else mask

/-- Bit `d` is set exactly when `d` is a valid jump destination. -/
def jumpMask (c : Code) : Nat := scan c c.size 0 0

theorem next_gt (c : Code) (pc : Nat) : pc < c.next pc :=
  (Chop.instruction_progress pc (c.byte pc)).1

theorem scan_spec (c : Code) (d : Nat) : ∀ fuel pc mask, c.size ≤ pc + fuel →
    ((scan c fuel pc mask).testBit d = true ↔
      mask.testBit d = true ∨ (Reaches c pc d ∧ d < c.size ∧ c.byte d = 0x5b)) := by
  intro fuel
  induction fuel with
  | zero =>
    intro pc mask h
    simp only [scan]
    constructor
    · exact Or.inl
    · rintro (h1 | ⟨h1, h2, _⟩)
      · exact h1
      · cases h1 with
        | refl => omega
        | step h3 _ => omega
  | succ fuel ih =>
    intro pc mask h
    have hn := next_gt c pc
    by_cases hp : pc < c.size
    · simp only [scan, hp, ite_true]
      rw [ih _ _ (by omega)]
      have split : Reaches c pc d ↔ d = pc ∨ Reaches c (c.next pc) d := by
        constructor
        · intro r
          cases r with
          | refl => exact Or.inl rfl
          | step _ r => exact Or.inr r
        · rintro (rfl | r)
          · exact .refl _
          · exact .step hp r
      rw [split]
      by_cases hb : c.byte pc = 0x5b
      · simp only [hb, ite_true, Nat.testBit_or, Nat.one_shiftLeft, Nat.testBit_two_pow,
          Bool.or_eq_true, decide_eq_true_eq]
        constructor
        · rintro ((h | rfl) | h)
          · exact Or.inl h
          · exact Or.inr ⟨Or.inl rfl, hp, hb⟩
          · exact Or.inr ⟨Or.inr h.1, h.2⟩
        · rintro (h | ⟨h | h, h2⟩)
          · exact Or.inl (Or.inl h)
          · exact Or.inl (Or.inr h.symm)
          · exact Or.inr ⟨h, h2⟩
      · simp only [hb, ite_false]
        constructor
        · rintro (h | h)
          · exact Or.inl h
          · exact Or.inr ⟨Or.inr h.1, h.2⟩
        · rintro (h | ⟨h | h, h2⟩)
          · exact Or.inl h
          · subst h; exact absurd h2.2 hb
          · exact Or.inr ⟨h, h2⟩
    · simp only [scan, hp, ite_false]
      constructor
      · exact Or.inl
      · rintro (h1 | ⟨h1, h2, _⟩)
        · exact h1
        · cases h1 with
          | refl => omega
          | step h3 _ => omega

/-- Soundness and completeness of jump-destination analysis for every bytecode. -/
theorem jumpMask_spec (c : Code) (d : Nat) :
    (jumpMask c).testBit d = true ↔ ValidDest c d := by
  simp [jumpMask, scan_spec c d c.size 0 0 (by omega), ValidDest]

end ChopCert
