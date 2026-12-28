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

-- SELFBALANCE reads the execution target after crediting the call value.
-- With a distinct payer, no amount of prepaid gas changes the recipient.
theorem recipient_balance (sender target prior amount gas : Nat)
    (apart : sender ≠ target) :
    frameBalance target sender target prior amount gas = prior + amount := by
  simp [frameBalance, Ne.symm apart]

-- When payer and target coincide the value cancels, even on repeated reads.
theorem self_call_debit (target prior amount gas : Nat) (funded : amount + gas ≤ prior) :
    frameBalance target target target prior amount gas + gas = prior := by
  rw [self_balance]
  omega

end Chop
