import Std

namespace Chop.MemorySize

/-- The exclusive end of the highest nonempty memory access in this frame. -/
def touch (prior offset size : Nat) : Nat :=
  if size = 0 then prior else max prior (offset + size)

def msize (extent : Nat) : Nat := ((extent + 31) / 32) * 32

theorem empty_ignored (prior offset : Nat) :
    touch prior offset 0 = prior := by simp [touch]

theorem rounded_cover (extent : Nat) :
    extent ≤ msize extent ∧ msize extent < extent + 32 := by
  unfold msize
  omega

theorem no_shrink (prior offset size : Nat) :
    msize prior ≤ msize (touch prior offset size) := by
  unfold touch msize
  split <;> omega

theorem range_covered (prior offset size : Nat) (h : 0 < size) :
    offset + size ≤ msize (touch prior offset size) := by
  unfold touch msize
  split <;> omega

/-- MCOPY observes both ranges, even when only the source reaches a new word. -/
theorem move_extent (prior dst src size : Nat) :
    touch (touch prior dst size) src size =
      touch prior (max dst src) size := by
  unfold touch
  split <;> omega

theorem load_fits_word (offset : Nat) (h : offset + 32 ≤ 2^256 - 32) :
    msize (offset + 32) < 2^256 := by
  have bound := (rounded_cover (offset + 32)).2
  omega

/-- Cumulative charge for active words, with the quadratic term rounded down. -/
def cost (words : Nat) : Nat := 3 * words + words * words / 512

theorem cost_mono {a b : Nat} (h : a ≤ b) : cost a ≤ cost b := by
  have square := Nat.mul_le_mul h h
  unfold cost
  omega

/-- Two expansions, including the two ends of MCOPY, cost as much as one. -/
theorem charge_in_stages {a b c : Nat} (h : a ≤ b) (k : b ≤ c) :
    (cost b - cost a) + (cost c - cost b) = cost c - cost a := by
  have ab := cost_mono h
  have bc := cost_mono k
  omega

theorem same_word_free {prior offset size : Nat}
    (h : msize (touch prior offset size) = msize prior) :
    cost (msize (touch prior offset size) / 32) - cost (msize prior / 32) = 0 := by
  simp [h]

end Chop.MemorySize
