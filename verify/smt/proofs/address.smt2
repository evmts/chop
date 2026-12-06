(set-logic QF_LIA)
; Decimal and both ASCII hex-letter ranges in the deployment sender check.
(declare-const ch Int)
(assert (or (and (<= 48 ch) (<= ch 57)) (and (<= 65 ch) (<= ch 70))
            (and (<= 97 ch) (<= ch 102))))
(define-fun digit () Int (ite (<= ch 57) (- ch 48) (ite (<= ch 70) (- ch 55) (- ch 87))))
(declare-const prefix Int)
(assert (and (>= prefix 0) (< prefix 91343852333181432387730302044767688728495783936)))
(check-sat)
; Appending the fortieth validated nibble cannot overflow an Ethereum address.
(assert (not (and (<= 0 digit) (< digit 16) (< (+ (* prefix 16) digit) 1461501637330902918203684832716283019655932542976))))
(check-sat)
