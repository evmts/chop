import Std

namespace Chop.Transient

-- Single top-level frame. Only persistent slots survive transaction exit.
abbrev Slots := Nat → Nat

structure Frame where
  persistent : Slots
  temporary : Slots

def start (db : Slots) : Frame := ⟨db, fun _ => 0⟩

def tstore (f : Frame) (key value : Nat) : Frame :=
  { f with temporary := fun k => if k = key then value else f.temporary k }

def finish (original : Slots) (f : Frame) (success : Bool) : Slots :=
  if success then f.persistent else original

theorem read_own_write (f : Frame) (k v : Nat) :
    (tstore f k v).temporary k = v := by
  simp [tstore]

theorem preserves_other_keys (f : Frame) (k j v : Nat) (h : j ≠ k) :
    (tstore f k v).temporary j = f.temporary j := by
  simp [tstore, h]

theorem last_write_wins (f : Frame) (k v w : Nat) :
    tstore (tstore f k v) k w = tstore f k w := by
  simp [tstore]
  funext j
  by_cases h : j = k <;> simp [h]

theorem no_persistent_effect (db : Slots) (f : Frame) (k v : Nat) (success : Bool) :
    finish db (tstore f k v) success = finish db f success := by
  rfl

theorem fresh_after_exit (db : Slots) (f : Frame) (k : Nat) (success : Bool) :
    (start (finish db f success)).temporary k = 0 := by
  rfl

end Chop.Transient
