import Std

namespace Chop.LogFilters

/-!
The cursor denotes the next unread block (the exclusive cursor in eth.ts
plus one). The chain advances monotonically between sequential polls.
The end bound here is inclusive, with a moving "latest" resolved to head.
-/

def initialNext (head : Nat) (start : Option Nat) : Nat :=
  min (head + 1) (start.getD (head + 1))

def included (next head lower upper block : Nat) : Prop :=
  max next lower ≤ block ∧ block ≤ min head upper

theorem explicit_start (head lower upper block : Nat) :
    included (initialNext head (some lower)) head lower upper block ↔
    lower ≤ block ∧ block ≤ upper ∧ block ≤ head := by
  simp only [included, initialNext, Option.getD]
  omega

theorem default_skips_history (head future upper block : Nat) (old : block ≤ head) :
    ¬ included (initialNext head none) future 0 upper block := by
  simp only [included, initialNext, Option.getD]
  omega

theorem no_replay (next head future lower upper block : Nat)
    (seen : included next head lower upper block) :
    ¬ included (head + 1) future lower upper block := by
  unfold included at *
  omega

theorem split_poll (next head future lower upper block : Nat)
    (advances : head ≤ future) (cursor : next ≤ head + 1) :
    (included next head lower upper block ∨ included (head + 1) future lower upper block) ↔
    included next future lower upper block := by
  unfold included
  omega

end Chop.LogFilters
