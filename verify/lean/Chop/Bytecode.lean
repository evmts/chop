import Std

namespace Chop

def nextPC (pc op : Nat) : Nat :=
  if 96 ≤ op ∧ op ≤ 127 then pc + 1 + (op - 95) else pc + 1

theorem instruction_progress (pc op : Nat) :
    pc < nextPC pc op ∧ nextPC pc op ≤ pc + 33 := by
  unfold nextPC
  split <;> omega

theorem push_skips_immediate (pc op i : Nat) (lo : 96 ≤ op) (hi : op ≤ 127)
    (first : pc < i) (last : i ≤ pc + (op - 95)) :
    pc < i ∧ i < nextPC pc op := by
  simp [nextPC, lo, hi]
  omega

end Chop
