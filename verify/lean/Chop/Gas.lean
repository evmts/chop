import Std

namespace Chop

def standardGas (z n create addresses keys auth : Nat) : Nat :=
  21000 + 4*z + 16*n + 32000*create + 2*create*((z+n+31)/32) +
    2400*addresses + 1900*keys + 25000*auth

def floorGas (z n : Nat) : Nat := 21000 + 10*(z + 4*n)

def pragueGas (z n create addresses keys auth : Nat) : Nat :=
  max (standardGas z n create addresses keys auth) (floorGas z n)

theorem prague_covers_floor (z n c a k t : Nat) :
    floorGas z n ≤ pragueGas z n c a k t := Nat.le_max_right ..

theorem prague_covers_standard (z n c a k t : Nat) :
    standardGas z n c a k t ≤ pragueGas z n c a k t := Nat.le_max_left ..

theorem transfer_price (z n : Nat) :
    pragueGas z n 0 0 0 0 = floorGas z n := by
  simp [pragueGas, standardGas, floorGas]
  omega

theorem initcode_words_cover (size : Nat) :
    size ≤ 32*((size+31)/32) ∧ 32*((size+31)/32) < size+32 := by omega

theorem initcode_words_monotone (smaller larger : Nat) (h : smaller ≤ larger) :
    (smaller+31)/32 ≤ (larger+31)/32 := by omega

/-- Appending bytes costs at least their standard calldata charge, even across
    a word boundary or a switch between the standard charge and the floor. -/
theorem prague_append_calldata (z n dz dn c a k t : Nat) :
    pragueGas z n c a k t + 4*dz + 16*dn ≤
      pragueGas (z+dz) (n+dn) c a k t := by
  have hwords := Nat.mul_le_mul_left (2*c)
    (initcode_words_monotone (z+n) (z+dz+(n+dn)) (by omega))
  unfold pragueGas standardGas floorGas
  omega

theorem prague_monotone_access_costs (z n c a₁ a₂ k₁ k₂ t₁ t₂ : Nat)
    (ha : a₁ ≤ a₂) (hk : k₁ ≤ k₂) (ht : t₁ ≤ t₂) :
    pragueGas z n c a₁ k₁ t₁ ≤ pragueGas z n c a₂ k₂ t₂ := by
  unfold pragueGas standardGas
  omega

end Chop
