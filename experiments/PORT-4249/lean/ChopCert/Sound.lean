import ChopCert.Analyze

/-! The analysis is sound for the model: no input can beat a certified bound. -/
namespace ChopCert

def Holds (env : Env) : AVal → Word → Prop
  | .top, _ => True
  | .const c, w => w = c
  | .word0, w => w = env.calldata 0

inductive Stack (env : Env) : List AVal → List Word → Prop
  | nil : Stack env [] []
  | cons {a w as ws} : Holds env a w → Stack env as ws → Stack env (a :: as) (w :: ws)

structure Rel (env : Env) (a : AState) (s : State) : Prop where
  pc : s.pc = a.pc
  stack : Stack env a.stack s.stack
  msize : s.msize = a.msize
  ptr : Holds env a.ptr (loadWord s.mem 64)

def Selects (env : Env) (sel : Option Word) : Prop :=
  ∀ w, sel = some w → shiftRight 224 (env.calldata 0) = w

theorem fromBits_getLsbD {n i : Nat} (f : Nat → Bool) (hi : i < n) :
    (fromBits n f).getLsbD i = f i := by
  rw [fromBits, BitVec.getLsbD_setWidth, BitVec.getLsbD_ofBoolListLE]
  simp [List.getD_eq_getElem?_getD, hi]

theorem loadWord_store_same (m : Mem) (o : Nat) (v : Word) :
    loadWord (storeWord m o v) o = v := by
  apply BitVec.eq_of_getLsbD_eq
  intro i hi
  have h1 : o ≤ o + (31 - i / 8) ∧ o + (31 - i / 8) < o + 32 := by omega
  have h2 : 8 * (31 - (o + (31 - i / 8) - o)) + i % 8 = i := by omega
  have h3 : i % 8 < 8 := by omega
  rw [loadWord, fromBits_getLsbD _ hi, storeWord, ite_eq_left h1, BitVec.getLsbD_extractLsb', h2]
  simp [h3]

theorem loadWord_store_apart (m : Mem) (o p : Nat) (v : Word) (h : o + 32 ≤ p ∨ p + 32 ≤ o) :
    loadWord (storeWord m o v) p = loadWord m p := by
  apply BitVec.eq_of_getLsbD_eq
  intro i hi
  have h1 : ¬ (o ≤ p + (31 - i / 8) ∧ p + (31 - i / 8) < o + 32) := by omega
  rw [loadWord, loadWord, fromBits_getLsbD _ hi, fromBits_getLsbD _ hi, storeWord,
    ite_eq_right h1]

theorem loadWord_zero (p : Nat) : loadWord (fun _ => 0) p = 0 := by
  apply BitVec.eq_of_getLsbD_eq
  intro i hi
  rw [loadWord, fromBits_getLsbD _ hi]
  simp

attribute [local irreducible] loadWord storeWord expand grow

namespace Stack
variable {env : Env} {as : List AVal} {ws : List Word}

theorem length (h : Stack env as ws) : ws.length = as.length := by
  induction h with
  | nil => rfl
  | cons _ _ ih => simp [ih]

theorem drop (h : Stack env as ws) : ∀ k, Stack env (as.drop k) (ws.drop k) := by
  induction h with
  | nil => intro k; simpa using Stack.nil
  | cons h t ih =>
    intro k
    cases k with
    | zero => exact .cons h t
    | succ k => simpa using ih k

theorem take (h : Stack env as ws) : ∀ k, Stack env (as.take k) (ws.take k) := by
  induction h with
  | nil => intro k; simpa using Stack.nil
  | cons h t ih =>
    intro k
    cases k with
    | zero => exact .nil
    | succ k => simpa using Stack.cons h (ih k)

theorem get (h : Stack env as ws) : ∀ (n : Nat) (a : AVal), as[n]? = some a →
    ∃ w, ws[n]? = some w ∧ Holds env a w := by
  induction h with
  | nil => intro n a h; simp at h
  | cons h t ih =>
    intro n a e
    cases n with
    | zero => simp at e; subst e; exact ⟨_, by simp, h⟩
    | succ n => simpa using ih n a (by simpa using e)

theorem set (h : Stack env as ws) {a : AVal} {w : Word} (hw : Holds env a w) :
    ∀ n : Nat, Stack env (as.set n a) (ws.set n w) := by
  induction h with
  | nil => intro n; simpa using Stack.nil
  | cons h t ih =>
    intro n
    cases n with
    | zero => exact .cons hw t
    | succ n => exact .cons h (ih n)

theorem consts (h : Stack env as ws) : ∀ cs, ChopCert.consts as = some cs → ws = cs := by
  induction h with
  | nil => intro cs e; simp [ChopCert.consts] at e; exact e.symm
  | cons h t ih =>
    rename_i a w as' ws'
    intro cs e
    cases a with
    | const c =>
      simp only [ChopCert.consts, Option.map_eq_some_iff] at e
      obtain ⟨r, hr, rfl⟩ := e
      rw [ih r hr, show w = c from h]
    | top => simp [ChopCert.consts] at e
    | word0 => simp [ChopCert.consts] at e

theorem lift (h : Stack env as ws) (f : List Word → Word) :
    Holds env (ChopCert.lift f as) (f ws) := by
  unfold ChopCert.lift
  split
  · next cs e => rw [h.consts cs e]; rfl
  · trivial

end Stack

theorem absShr_sound {env : Env} {sel : Option Word} (hs : Selects env sel) {n v : AVal}
    {n' v' : Word} (hn : Holds env n n') (hv : Holds env v v') :
    Holds env (absShr sel n v) (shiftRight n' v') := by
  unfold absShr
  split
  · rw [show n' = _ from hn, show v' = _ from hv]; rfl
  · split
    · split
      · next e =>
        rw [show n' = _ from hn, show v' = _ from hv, e]
        exact hs _ rfl
      · trivial
    · trivial
  · trivial

/-- What an abstract step promises about the concrete one. -/
def Simulates (env : Env) (s : State) (r : Res) : AStep → Prop
  | .halt cost rev => cost + 2300 ≤ s.gas → ∃ h s', r = .halt h s' ∧ h ≠ .fault ∧
      (rev = false → h.isRevert = false) ∧ s.gas ≤ s'.gas + cost
  | .next cost a => cost + 2300 ≤ s.gas → ∃ s', r = .next s' ∧ Rel env a s' ∧
      s.gas ≤ s'.gas + cost
  | .fork cost a₁ a₂ => cost + 2300 ≤ s.gas → ∃ s', r = .next s' ∧
      (Rel env a₁ s' ∨ Rel env a₂ s') ∧ s.gas ≤ s'.gas + cost

/-- Straight-line steps: matching successors, and a real price no higher than the bound. -/
theorem go_sound {env : Env} {a : AState} {s : State} {cost cost' pc : Nat}
    {st : List AVal} {st' : List Word} {r : AStep}
    (e : a.go cost pc st = .ok r) (hst : Stack env st st') (hc : cost' ≤ cost)
    (hm : s.msize = a.msize) (hp : Holds env a.ptr (loadWord s.mem 64)) :
    Simulates env s (s.go cost' pc st') r := by
  unfold AState.go at e
  split at e
  · next hl =>
    cases e
    intro hg
    have hl' := hst.length
    refine ⟨_, ite_eq_left ⟨by omega, by omega⟩, ⟨rfl, hst, hm, hp⟩, ?_⟩
    simp only
    omega
  · cases e

theorem finish_sound {env : Env} {s : State} {cost : Nat} {h : Halt} {rev : Bool}
    (hf : h ≠ .fault) (hr : rev = false → h.isRevert = false) :
    Simulates env s (s.finish cost h) (.halt cost rev) := by
  intro hg
  refine ⟨h, _, ite_eq_left (by omega), hf, hr, ?_⟩
  simp only
  omega

/-- Changing only memory bookkeeping leaves the gas that `Simulates` talks about alone. -/
theorem Simulates.of_gas {env : Env} {s t : State} {r : Res} {x : AStep} (h : t.gas = s.gas)
    (k : Simulates env t r x) : Simulates env s r x := by
  cases x <;> simpa only [Simulates, h] using k

theorem storePtr_sound {env : Env} {ptr v : AVal} {m : Mem} {o : Nat} {w : Word}
    (hp : Holds env ptr (loadWord m 64)) (hv : Holds env v w) :
    Holds env (storePtr ptr o v) (loadWord (storeWord m o w) 64) := by
  unfold storePtr
  split
  · next h => subst h; rw [loadWord_store_same]; exact hv
  · split
    · next h => rw [loadWord_store_apart _ _ _ _ (by omega)]; exact hp
    · trivial

theorem step_sound {c : Code} {mask : Nat} {env : Env} {sel : Option Word} {a : AState}
    {s : State} {r : AStep} (hs : Selects env sel) (h : Rel env a s)
    (e : astep c mask sel a = .ok r) : Simulates env s (step c mask env s) r := by
  obtain ⟨apc, ast, am, ap⟩ := a
  obtain ⟨pc, st, mem, ms, sto, gas, clk⟩ := s
  obtain ⟨h1, h2, h3, h4⟩ := h
  simp only at h1 h2 h3 h4
  subst h1 h3
  unfold astep at e
  unfold step
  simp only at e ⊢
  split at e
  case isFalse hp =>
    cases e
    rw [ite_eq_right hp]
    exact fun _ => ⟨_, _, rfl, by simp, fun _ => rfl, by simp⟩
  case isTrue hp =>
  rw [ite_eq_left hp]
  have same := h4
  generalize decode c pc = op at e ⊢
  cases op with
  | pure k cost f =>
    simp only at e ⊢
    split at e
    · next hk =>
      rw [ite_eq_left (by rw [h2.length]; exact hk)]
      exact go_sound e (.cons ((h2.take k).lift f) (h2.drop k)) (Nat.le_refl _) rfl h4
    · cases e
  | read op cost => exact go_sound e (.cons trivial h2) (Nat.le_refl _) rfl h4
  | calldataload =>
    cases h2 with
    | nil => cases e
    | @cons a w as ws hd tl =>
      cases a with
      | const v =>
        refine go_sound e (.cons ?_ tl) (Nat.le_refl _) rfl h4
        split
        · next hv => rw [show w = v from hd, hv]; rfl
        · trivial
      | top => exact go_sound e (.cons trivial tl) (Nat.le_refl _) rfl h4
      | word0 => exact go_sound e (.cons trivial tl) (Nat.le_refl _) rfl h4
  | shr =>
    cases h2 with
    | nil => cases e
    | cons hd tl =>
      cases tl with
      | nil => cases e
      | cons hd' tl => exact go_sound e (.cons (absShr_sound hs hd hd') tl) (Nat.le_refl _) rfl h4
  | pop =>
    cases h2 with
    | nil => cases e
    | cons hd tl => exact go_sound e tl (Nat.le_refl _) rfl h4
  | dup n =>
    simp only at e ⊢
    split at e
    · next v hv =>
      obtain ⟨w, hw, hold⟩ := h2.get n v hv
      rw [hw]
      exact go_sound e (.cons hold h2) (Nat.le_refl _) rfl h4
    · cases e
  | swap n =>
    cases h2 with
    | nil => cases e
    | cons hd tl =>
      simp only at e ⊢
      split at e
      · next v hv =>
        obtain ⟨w, hw, hold⟩ := tl.get (n - 1) v hv
        rw [hw]
        exact go_sound e (.cons hold (tl.set hd (n - 1))) (Nat.le_refl _) rfl h4
      · cases e
  | mload =>
    cases h2 with
    | nil => cases e
    | @cons a w as ws hd tl =>
      cases a with
      | const v =>
        cases hd
        simp only at e ⊢
        refine .of_gas ?_ (go_sound e (.cons ?_ tl) (Nat.le_refl _) rfl h4)
        · rfl
        split
        · next hv => rw [hv]; exact h4
        · trivial
      | top => cases e
      | word0 => cases e
  | mstore =>
    cases h2 with
    | nil => cases e
    | @cons a w as ws hd tl =>
      cases a with
      | const v =>
        cases hd
        cases tl with
        | nil => cases e
        | cons hd' tl =>
          simp only at e ⊢
          refine .of_gas ?_ (go_sound e tl (Nat.le_refl _) rfl (storePtr_sound h4 hd'))
          rfl
      | top => cases e
      | word0 => cases e
  | sload =>
    cases h2 with
    | nil => cases e
    | cons hd tl => exact go_sound e (.cons trivial tl) (env.sload_le _) rfl h4
  | sstore =>
    cases h2 with
    | nil => cases e
    | cons hd tl =>
      cases tl with
      | nil => cases e
      | cons hd' tl =>
        by_cases hg : gas ≤ 2300
        · simp only [AState.go] at e
          split at e
          · cases e
            intro h
            simp only at h
            omega
          · cases e
        · simp only [ite_eq_right hg]
          refine .of_gas ?_ (go_sound e tl (env.sstore_le _) rfl h4)
          rfl
  | keccak =>
    cases h2 with
    | nil => cases e
    | @cons a w as ws hd tl =>
      cases tl with
      | nil => cases a <;> cases e
      | @cons b x bs xs hd' tl =>
        cases a <;> cases b <;> try cases e
        cases hd; cases hd'
        simp only at e ⊢
        refine .of_gas ?_ (go_sound e (.cons trivial tl) (Nat.le_refl _) rfl h4)
        rfl
  | log t =>
    cases h2 with
    | nil => cases e
    | @cons a w as ws hd tl =>
      cases tl with
      | nil => cases a <;> cases e
      | @cons b x bs xs hd' tl =>
        cases a <;> cases b <;> try cases e
        cases hd; cases hd'
        simp only at e ⊢
        split at e
        · next ht =>
          rw [ite_eq_left (by rw [tl.length]; exact ht)]
          refine .of_gas ?_ (go_sound e (tl.drop t) (Nat.le_refl _) rfl h4)
          rfl
        · cases e
  | jump =>
    cases h2 with
    | nil => cases e
    | @cons a w as ws hd tl =>
      cases a with
      | const v =>
        cases hd
        simp only at e ⊢
        split at e
        · next hm => rw [ite_eq_left hm]; exact go_sound e tl (Nat.le_refl _) rfl h4
        · cases e
      | top => cases e
      | word0 => cases e
  | jumpi =>
    cases h2 with
    | nil => cases e
    | @cons a w as ws hd tl =>
      cases a with
      | top => cases tl <;> cases e
      | word0 => cases tl <;> cases e
      | const v =>
        cases hd
        cases tl with
        | nil => cases e
        | @cons b x bs xs hd' tl =>
          have fork : ∀ (_ : (if mask.testBit w.toNat then
                if bs.length ≤ 1024 then
                  .ok (.fork 10 { pc := c.next pc, stack := bs, msize := ms, ptr := ap }
                    { pc := w.toNat, stack := bs, msize := ms, ptr := ap })
                else .error "stack overflow"
              else .error "invalid jump destination" : Except String AStep) = .ok r),
              Simulates env ⟨pc, w :: x :: xs, mem, ms, sto, gas, clk⟩
                (if x = 0 then State.go ⟨pc, w :: x :: xs, mem, ms, sto, gas, clk⟩ 10 (c.next pc) xs
                 else if mask.testBit w.toNat then
                  State.go ⟨pc, w :: x :: xs, mem, ms, sto, gas, clk⟩ 10 w.toNat xs
                 else .halt .fault ⟨pc, w :: x :: xs, mem, ms, sto, gas, clk⟩) r := by
            intro e
            split at e
            · next hm =>
              split at e
              · next hl =>
                cases e
                intro hg
                have hl' := tl.length
                simp only at hg
                rw [ite_eq_left hm]
                split
                · exact ⟨_, ite_eq_left ⟨by simp only; omega, by omega⟩, .inl ⟨rfl, tl, rfl, h4⟩,
                    by simp only; omega⟩
                · exact ⟨_, ite_eq_left ⟨by simp only; omega, by omega⟩, .inr ⟨rfl, tl, rfl, h4⟩,
                    by simp only; omega⟩
              · cases e
            · cases e
          cases b with
          | const y =>
            cases hd'
            simp only at e ⊢
            split at e
            · next hy => rw [ite_eq_left hy]; exact go_sound e tl (Nat.le_refl _) rfl h4
            · next hy =>
              rw [ite_eq_right hy]
              split at e
              · next hm => rw [ite_eq_left hm]; exact go_sound e tl (Nat.le_refl _) rfl h4
              · cases e
          | top => exact fork e
          | word0 => exact fork e
  | jumpdest => exact go_sound e h2 (Nat.le_refl _) rfl h4
  | stop =>
    cases e
    exact fun _ => ⟨_, _, rfl, by simp, fun _ => rfl, by simp⟩
  | ret =>
    cases h2 with
    | nil => cases e
    | @cons a w as ws hd tl =>
      cases tl with
      | nil => cases a <;> cases e
      | @cons b x bs xs hd' tl =>
        cases a <;> cases b <;> try cases e
        cases hd; cases hd'
        exact finish_sound (by simp) fun _ => rfl
  | revert =>
    cases h2 with
    | nil => cases e
    | @cons a w as ws hd tl =>
      cases tl with
      | nil => cases a <;> cases e
      | @cons b x bs xs hd' tl =>
        cases a <;> cases b <;> try cases e
        cases hd; cases hd'
        exact finish_sound (by simp) (by simp)
  | unsupported => cases e

theorem explore_sound {c : Code} {mask : Nat} {env : Env} {sel : Option Word}
    (hs : Selects env sel) : ∀ (fuel : Nat) (a : AState) (budget : Nat) (b : Bound) (left : Nat)
    (s : State), explore c mask sel fuel a budget = .ok (b, left) → Rel env a s →
    b.gas + 2300 ≤ s.gas → ∃ h s', run c mask env fuel s = some (h, s') ∧ h ≠ .fault ∧
      (b.reverts = false → h.isRevert = false) ∧ s.gas ≤ s'.gas + b.gas := by
  intro fuel
  induction fuel with
  | zero => intro a budget b left s e; cases e
  | succ fuel ih =>
    intro a budget b left s e hr hg
    unfold explore at e
    split at e
    · cases e
    split at e
    · cases e
    · next cost rev ha =>
      cases e
      obtain ⟨h, s', e1, e2, e3, e4⟩ := step_sound hs hr ha hg
      exact ⟨h, s', by simp only [run, e1], e2, e3, e4⟩
    · next cost a' ha =>
      split at e
      · cases e
      · next r l hx =>
        cases e
        simp only at hg ⊢
        obtain ⟨s₁, e1, r1, g1⟩ := step_sound hs hr ha (by omega)
        obtain ⟨h, s', e2, e3, e4, e5⟩ := ih _ _ _ _ s₁ hx r1 (by omega)
        exact ⟨h, s', by simp only [run, e1, e2], e3, e4, by omega⟩
    · next cost a₁ a₂ ha =>
      split at e
      · cases e
      next r₁ l₁ hx₁ =>
      split at e
      · cases e
      next r₂ l₂ hx₂ =>
      cases e
      simp only [Bool.or_eq_false_iff] at hg ⊢
      have m1 := Nat.le_max_left r₁.gas r₂.gas
      have m2 := Nat.le_max_right r₁.gas r₂.gas
      obtain ⟨s₁, e1, r1, g1⟩ := step_sound hs hr ha (by omega)
      rcases r1 with r1 | r1
      · obtain ⟨h, s', e2, e3, e4, e5⟩ := ih _ _ _ _ s₁ hx₁ r1 (by omega)
        exact ⟨h, s', by simp only [run, e1, e2], e3, fun k => e4 k.1, by omega⟩
      · obtain ⟨h, s', e2, e3, e4, e5⟩ := ih _ _ _ _ s₁ hx₂ r1 (by omega)
        exact ⟨h, s', by simp only [run, e1, e2], e3, fun k => e4 k.2, by omega⟩

/-- **Certificate.** If `certify` returns a bound for some bytecode, then for every caller,
value, calldata, storage, hash function and warm/cold access pattern (and, when a selector is
given, every calldata carrying it), a call given `b.gas + 2300` gas or more halts without any
fault, never spends more than `b.gas`, and reverts only if `b.reverts` says it may. -/
theorem certify_sound {c : Code} {sel : Option Word} {depth budget : Nat} {b : Bound}
    (e : certify c sel depth budget = .ok b) (env : Env) (hs : Selects env sel)
    (storage : Word → Word) (gas : Nat) (hg : b.gas + 2300 ≤ gas) :
    ∃ h s', run c (jumpMask c) env depth (initial gas storage) = some (h, s') ∧ h ≠ .fault ∧
      (b.reverts = false → h.isRevert = false) ∧ gas ≤ s'.gas + b.gas := by
  unfold certify at e
  split at e
  · next r l hx =>
    cases e
    refine explore_sound hs depth astart budget b l (initial gas storage) hx ?_ hg
    refine ⟨rfl, .nil, rfl, ?_⟩
    exact loadWord_zero 64
  · cases e

theorem certifies_sound {c : Code} {sel : Option Word} {depth budget : Nat} {b : Bound}
    (e : certifies c sel depth budget b = true) : certify c sel depth budget = .ok b := by
  unfold certifies at e
  split at e
  · next r hr => rw [hr, of_decide_eq_true e]
  · cases e

end ChopCert
