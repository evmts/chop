import Std

namespace Chop

def standardGas (z n create addresses keys auth : Nat) : Nat :=
  21000 + 4*z + 16*n + 32000*create + 2*create*((z+n+31)/32) +
    2400*addresses + 1900*keys + 12500*auth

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

end Chop
