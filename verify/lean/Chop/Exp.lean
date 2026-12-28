import Std

namespace Chop.Exp

def word : Nat := 2 ^ 256

/-- The loop must preserve the value obtained by processing all remaining bits. -/
def value (acc base bits : Nat) : Nat := (acc * base ^ bits) % word

theorem evenStep (acc base k : Nat) :
    value acc (base * base % word) k = value acc base (2 * k) := by
  unfold value
  rw [Nat.pow_mul, Nat.pow_two, Nat.mul_mod acc, ← Nat.pow_mod, ← Nat.mul_mod]

theorem oddStep (acc base k : Nat) :
    value (acc * base % word) (base * base % word) k = value acc base (2 * k + 1) := by
  unfold value
  rw [Nat.pow_succ, Nat.pow_mul, Nat.pow_two, Nat.mod_mul_mod,
      Nat.mul_mod (acc * base), ← Nat.pow_mod, ← Nat.mul_mod]
  rw [Nat.mul_assoc, Nat.mul_comm base]

theorem finish (acc base : Nat) (bounded : acc < word) : value acc base 0 = acc := by
  simp [value, Nat.mod_eq_of_lt bounded]

theorem progress (bits : Nat) (remaining : 0 < bits) : bits / 2 < bits := by
  omega

theorem initial (base bits : Nat) : value 1 base bits = base ^ bits % word := by
  simp [value]

end Chop.Exp
