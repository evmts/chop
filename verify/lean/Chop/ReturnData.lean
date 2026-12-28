import Std

namespace Chop.ReturnData

/-- A copy may read only bytes produced by the previous child call. -/
def valid (available source size : Nat) : Prop := source + size ≤ available

theorem initial (source size : Nat) :
    valid 0 source size ↔ source = 0 ∧ size = 0 := by
  unfold valid
  omega

theorem zero_length (available source : Nat) :
    valid available source 0 ↔ source ≤ available := by
  simp [valid]

theorem no_wrap (available source size : Nat)
    (buffer : available < 2 ^ 256) (overflow : 2 ^ 256 ≤ source + size) :
    ¬ valid available source size := by
  unfold valid
  omega

end Chop.ReturnData
