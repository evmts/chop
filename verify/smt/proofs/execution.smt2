(set-logic QF_LIA)
(declare-const standard Int)
(declare-const floorGas Int)
(declare-const gasLimit Int)
(declare-const execution Int)
(declare-const refund Int)
(define-fun minimum () Int (ite (> floorGas standard) floorGas standard))
; Admitted transaction and execution respecting the budget passed to the EVM.
(assert (and (>= standard 0) (>= floorGas 0) (>= gasLimit minimum)
             (<= 0 execution) (<= execution (- gasLimit standard)) (<= 0 refund)))
(define-fun cost () Int (+ standard execution))
; EIP-3529 caps the refund at a fifth of the gas spent.
(define-fun cap () Int (div cost 5))
(define-fun net () Int (- cost (ite (< refund cap) refund cap)))
; EIP-7623 sets the calldata floor, not the intrinsic gas, as the least a transaction pays.
(define-fun charged () Int (ite (< net floorGas) floorGas net))
(check-sat)
; Settlement honors the floor, stays within the reservation and returns at most a fifth.
(assert (not (and (<= floorGas charged) (=> (>= net floorGas) (= charged net))
                  (<= charged gasLimit) (<= (- cost charged) cap)
                  (=> (= refund 0) (= charged (ite (< cost floorGas) floorGas cost))))))
(check-sat)
