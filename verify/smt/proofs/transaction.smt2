(set-logic QF_LIA)
(declare-const stored Int)
(declare-const supplied Int)
(declare-const hasNonce Bool)
(define-fun selected () Int (ite hasNonce supplied stored))
(assert (and (>= stored 0) (= selected stored)))
(check-sat)
; The miner rechecks the selected nonce against canonical state before execution.
; After sender mutation, an explicit replay of the same nonce is too low.
(define-fun updated () Int (+ selected 1))
(assert (not (and (> updated stored) (< selected updated))))
(check-sat)
