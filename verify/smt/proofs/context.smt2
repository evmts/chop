; The accumulator for a 20-byte address has at most 19 bytes before the last step.
; Model the last byte separately to check both zero extension and big-endian order.
(set-logic QF_BV)
(declare-const op (_ BitVec 8))
(declare-const contract (_ BitVec 160))
(declare-const sender (_ BitVec 160))
(assert (or (= op #x30) (= op #x32) (= op #x33)))
(define-fun source () (_ BitVec 160) (ite (= op #x30) contract sender))
(define-fun prefix () (_ BitVec 256) ((_ zero_extend 104) ((_ extract 159 8) source)))
(define-fun lastByte () (_ BitVec 256) ((_ zero_extend 248) ((_ extract 7 0) source)))
(define-fun word () (_ BitVec 256) (bvor (bvshl prefix (_ bv8 256)) lastByte))
(check-sat)
(assert (not (and
  (= ((_ extract 255 160) word) (_ bv0 96))
  (=> (= op #x30) (= ((_ extract 159 0) word) contract))
  (=> (= op #x32) (= ((_ extract 159 0) word) sender))
  (=> (= op #x33) (= ((_ extract 159 0) word) sender)))))
(check-sat)
