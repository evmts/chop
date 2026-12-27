; Packed-word semantics on normalized EVM stack inputs. Compare SIGNEXTEND
; with an arithmetic shift pair and BYTE with moving the byte to the top.
(set-logic QF_BV)
(define-sort W () (_ BitVec 256))
(declare-const x W)
(declare-const y W)
(declare-const n W)
(define-fun zero () W (_ bv0 256))
(define-fun lo () W (_ bv255 256))
(define-fun last () W (_ bv31 256))
(define-fun delta ((i W)) W (bvshl (bvsub last i) (_ bv3 256)))
(define-fun selected ((i W)) W
  (ite (bvugt i last) zero (bvand (bvlshr x (delta i)) lo)))
(define-fun extended ((i W)) W
  (ite (bvuge i last) x (bvashr (bvshl x (delta i)) (delta i))))
(define-fun sign-index ((i W)) W (bvadd (bvshl i (_ bv3 256)) (_ bv7 256)))
(define-fun high-mask ((i W)) W (bvshl (bvnot zero) (sign-index i)))
(define-fun negative ((i W)) Bool
  (not (= (bvand (bvlshr x (sign-index i)) (_ bv1 256)) zero)))
(define-fun masked ((i W)) W
  (ite (negative i) (bvor x (high-mask i)) (bvand x (bvnot (high-mask i)))))
(define-fun mismatch ((i W)) Bool
  (or (not (= (extended i) (masked i)))
      (not (= (selected i) (bvlshr (bvshl x (bvshl i (_ bv3 256))) (_ bv248 256))))))
(define-fun left () W (ite (bvuge n (_ bv256 256)) zero (bvshl x n)))
(define-fun right () W (bvashr x (ite (bvuge n lo) lo n)))
(check-sat)
(assert (or
  ; Below 255 the original operand is used. For the boundary and larger
  ; shifts verify the constant limits directly.
  (and (bvuge n lo) (not (= right (ite (bvslt x zero) (bvnot zero) zero))))
  (and (bvugt n lo) (not (= left zero)))
  (not (= (bvxor (bvxor x y) y) x))
  (not (= (bvor (bvand x y) (bvand x (bvnot y))) x))
  (and (bvugt n last) (or (not (= (selected n) zero)) (not (= (extended n) x))))
  ; Enumerate all in-range indices to simplify constant shifts before solving.
  (mismatch (_ bv0 256)) (mismatch (_ bv1 256)) (mismatch (_ bv2 256)) (mismatch (_ bv3 256))
  (mismatch (_ bv4 256)) (mismatch (_ bv5 256)) (mismatch (_ bv6 256)) (mismatch (_ bv7 256))
  (mismatch (_ bv8 256)) (mismatch (_ bv9 256)) (mismatch (_ bv10 256)) (mismatch (_ bv11 256))
  (mismatch (_ bv12 256)) (mismatch (_ bv13 256)) (mismatch (_ bv14 256)) (mismatch (_ bv15 256))
  (mismatch (_ bv16 256)) (mismatch (_ bv17 256)) (mismatch (_ bv18 256)) (mismatch (_ bv19 256))
  (mismatch (_ bv20 256)) (mismatch (_ bv21 256)) (mismatch (_ bv22 256)) (mismatch (_ bv23 256))
  (mismatch (_ bv24 256)) (mismatch (_ bv25 256)) (mismatch (_ bv26 256)) (mismatch (_ bv27 256))
  (mismatch (_ bv28 256)) (mismatch (_ bv29 256)) (mismatch (_ bv30 256)) (mismatch (_ bv31 256))))
(check-sat)
