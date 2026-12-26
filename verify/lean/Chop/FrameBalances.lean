import Std

namespace Chop

-- Abstract BALANCE read, in wei, before unused gas is refunded.
def frameBalance (key sender target funds amount gas : Nat) : Nat :=
  funds + (if key = target then amount else 0) -
    (if key = sender then amount + gas else 0)

theorem other_balance (key sender target funds amount gas : Nat)
    (hs : key ≠ sender) (ht : key ≠ target) :
    frameBalance key sender target funds amount gas = funds := by
  simp [frameBalance, hs, ht]

theorem self_balance (sender funds amount gas : Nat) :
    frameBalance sender sender sender funds amount gas = funds - gas := by
  simp [frameBalance]
  omega

theorem transfer_conservation (sender target funds prior amount gas : Nat)
    (apart : sender ≠ target) (funded : amount + gas ≤ funds) :
    frameBalance sender sender target funds amount gas +
    frameBalance target sender target prior amount gas + gas = funds + prior := by
  simp [frameBalance, apart, Ne.symm apart]
  omega

end Chop
