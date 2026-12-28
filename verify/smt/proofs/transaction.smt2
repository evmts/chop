(set-logic QF_LIA)
(declare-const stored Int)
(declare-const supplied Int)
(declare-const hasNonce Bool)
(declare-const settled Int)
(define-fun selected () Int (ite hasNonce supplied stored))
(assert (and (>= stored 0) (>= selected stored)))
(check-sat)
; Execution may advance the nonce of a contract sender beyond the transaction's own.
; After sender mutation, an explicit replay of the same nonce is too low.
(define-fun updated () Int (ite (> settled selected) settled (+ selected 1)))
(assert (not (and (> updated stored) (< selected updated))))
(check-sat)
