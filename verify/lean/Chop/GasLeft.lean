import Std

namespace Chop.GasLeft

/-- The frame budget is measured after intrinsic gas is removed. -/
def remaining (budget spent : Nat) : Option Nat :=
  if spent + 2 ≤ budget then some (budget - (spent + 2)) else none

theorem pays_for_itself (budget spent : Nat) (h : spent + 2 ≤ budget) :
    remaining budget spent = some (budget - spent - 2) := by
  simp [remaining, h, Nat.sub_sub]

theorem exact_budget (spent : Nat) : remaining (spent + 2) spent = some 0 := by
  simp [remaining]

theorem insufficient (budget spent : Nat) (h : budget < spent + 2) :
    remaining budget spent = none := by
  simp [remaining, Nat.not_le.mpr h]

theorem conservation (limit intrinsic spent left : Nat)
    (h : remaining (limit - intrinsic) spent = some left) :
    intrinsic + spent + 2 + left = limit := by
  unfold remaining at h
  split at h
  · have heq := Option.some.inj h
    omega
  · contradiction

end Chop.GasLeft
