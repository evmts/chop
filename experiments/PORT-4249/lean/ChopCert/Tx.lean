import Chop.Gas

/-! Transaction admission gas, stated over the transaction's bytes and the protocol's
named constants, then compared with the maintained `Chop.pragueGas` model. -/
namespace ChopCert.Tx

structure Rules where
  eip2028 : Bool
  eip2930 : Bool
  eip3860 : Bool
  eip7623 : Bool
  eip7702 : Bool

def prague : Rules := ⟨true, true, true, true, true⟩
def cancun : Rules := ⟨true, true, true, false, false⟩

/-- EIP-7702 `PER_EMPTY_ACCOUNT_COST`, charged up front for every authorization tuple.
`PER_AUTH_BASE_COST` (12500) only determines the later refund for existing accounts. -/
def perEmptyAccountCost : Nat := 25000

structure Tx where
  data : List (BitVec 8)
  create : Bool
  addresses : Nat
  keys : Nat
  auths : Nat

def Tx.zeros (t : Tx) : Nat := t.data.countP (· == 0)
def Tx.nonzeros (t : Tx) : Nat := t.data.countP (fun b => !(b == 0))

def standard (r : Rules) (t : Tx) : Nat :=
  21000 + 4 * t.zeros + (if r.eip2028 then 16 else 68) * t.nonzeros
    + (if t.create then 32000 else 0)
    + (if r.eip3860 && t.create then 2 * ((t.data.length + 31) / 32) else 0)
    + (if r.eip2930 then 2400 * t.addresses + 1900 * t.keys else 0)
    + (if r.eip7702 then perEmptyAccountCost * t.auths else 0)

def floor (r : Rules) (t : Tx) : Nat :=
  if r.eip7623 then 21000 + 10 * (t.zeros + 4 * t.nonzeros) else 0

def minimum (r : Rules) (t : Tx) : Nat := max (standard r t) (floor r t)

theorem zeros_add_nonzeros (t : Tx) : t.zeros + t.nonzeros = t.data.length := by
  unfold Tx.zeros Tx.nonzeros
  induction t.data with
  | nil => rfl
  | cons b bs ih =>
    rw [List.countP_cons, List.countP_cons, List.length_cons, ← ih]
    generalize (b == 0) = z
    cases z <;> simp only [Bool.not_true, Bool.not_false, ite_true, Bool.false_eq_true, ite_false] <;> omega

/-- The maintained model's standard cost is short by exactly 12500 gas per authorization. -/
theorem maintained_standard_shortfall (t : Tx) :
    standard prague t =
      Chop.standardGas t.zeros t.nonzeros (if t.create then 1 else 0) t.addresses t.keys t.auths
        + 12500 * t.auths := by
  have h := zeros_add_nonzeros t
  cases hc : t.create <;>
    simp [standard, prague, Chop.standardGas, perEmptyAccountCost, hc, h] <;> omega

/-- Without authorizations the maintained model and this one agree for every transaction. -/
theorem maintained_agrees_without_auths (t : Tx) (h : t.auths = 0) :
    minimum prague t =
      Chop.pragueGas t.zeros t.nonzeros (if t.create then 1 else 0) t.addresses t.keys 0 := by
  have hs := maintained_standard_shortfall t
  rw [h] at hs
  simp only [minimum, Chop.pragueGas, hs]
  simp [floor, prague, Chop.floorGas]

/-- The smallest disagreement: one authorization, no calldata. -/
theorem maintained_undercharges_one_auth :
    minimum prague ⟨[], false, 0, 0, 1⟩ = 46000 ∧ Chop.pragueGas 0 0 0 0 0 1 = 33500 := by
  decide

end ChopCert.Tx
