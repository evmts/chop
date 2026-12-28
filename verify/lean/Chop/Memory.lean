import Std

namespace Chop

/-- MCOPY observes bytes from memory before any writes, even on overlap. -/
def moveBytes (before : Nat → UInt8) (dest src size i : Nat) : UInt8 :=
  if dest ≤ i ∧ i < dest + size then before (src + (i - dest)) else before i

theorem move_reads_snapshot (before : Nat → UInt8) (dest src size k : Nat)
    (inside : k < size) :
    moveBytes before dest src size (dest + k) = before (src + k) := by
  unfold moveBytes
  rw [ite_eq_left (by omega), Nat.add_sub_cancel_left]

theorem move_preserves_neighbors (before : Nat → UInt8) (dest src size i : Nat)
    (outside : i < dest ∨ dest + size ≤ i) :
    moveBytes before dest src size i = before i := by
  unfold moveBytes
  rw [ite_eq_right (by omega)]

theorem empty_move_identity (before : Nat → UInt8) (dest src i : Nat) :
    moveBytes before dest src 0 i = before i :=
  move_preserves_neighbors before dest src 0 i (by omega)

/-- A leftward move can copy the low addresses first without overwriting
    the remaining source, even when the two ranges overlap. -/
theorem move_split_forward (before : Nat → UInt8) (dest src lo hi : Nat)
    (direction : dest ≤ src) :
    moveBytes (moveBytes before dest src lo) (dest + lo) (src + lo) hi =
      moveBytes before dest src (lo + hi) := by
  funext i
  unfold moveBytes
  repeat
    first | rfl | omega | exact congrArg before (by omega) | split

/-- A rightward move requires the opposite order when the ranges overlap. -/
theorem move_split_backward (before : Nat → UInt8) (dest src lo hi : Nat)
    (direction : src ≤ dest) :
    moveBytes (moveBytes before (dest + lo) (src + lo) hi) dest src lo =
      moveBytes before dest src (lo + hi) := by
  funext i
  unfold moveBytes
  repeat
    first | rfl | omega | exact congrArg before (by omega) | split

theorem store_low_byte (word : Nat) :
    word % 256 < 256 ∧ 256 * (word / 256) + word % 256 = word := by
  omega

end Chop
