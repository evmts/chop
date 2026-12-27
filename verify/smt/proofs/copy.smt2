; Nonnegative stack words are widened to BigInt before checking the extent.
; A full-width offset is permitted when the copy is empty.
(set-logic QF_LIA)
(declare-const dest Int)
(declare-const size Int)
(declare-const offset Int)
(declare-const available Int)
(declare-const i Int)
(assert (and (>= dest 0) (>= size 0) (>= offset 0) (>= available 0)))
(assert (or (= size 0) (<= (+ dest size) 4096)))
(define-fun inRange () Bool (and (>= i 0) (< i size)))
(define-fun words () Int (div (+ size 31) 32))
; subarray truncates the source slice to its available suffix.
(define-fun count () Int
  (ite (>= offset available) 0 (ite (<= (+ offset size) available) size (- available offset))))
; MCOPY requires both ranges to fit. At a written index dest+i,
; the pre-move source address is offset+i even when the ranges overlap.
(define-fun acceptedMove () Bool (or (= size 0) (<= (+ offset size) 4096)))
(define-fun sourceIndex ((index Int)) Int (+ offset (- index dest)))
(check-sat)
(assert (not (and
  (=> (and acceptedMove inRange)
      (and (<= 0 (sourceIndex (+ dest i))) (< (sourceIndex (+ dest i)) 4096)
           (= (sourceIndex (+ dest i)) (+ offset i))))
  (=> (= size 0) acceptedMove)
  (<= 0 count) (<= count size)
  (=> inRange (and (<= 0 (+ dest i)) (< (+ dest i) 4096)))
  (=> inRange (= (< i count) (< (+ offset i) available)))
  (=> (= size 0) (and (= count 0) (= words 0)))
  (<= size (* 32 words))
  (< (* 32 words) (+ size 32))
  (<= (+ 3 (* 3 words)) 387))))
(check-sat)
