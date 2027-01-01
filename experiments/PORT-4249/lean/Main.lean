import ChopCert.Sound
import ChopCert.Tx

/-! Line-oriented front end. Each command reads one case per line from standard input.

  bound   CODE SELECTOR|-                       certified bound, or the reason there is none
  dests   CODE                                  valid jump destinations
  txgas   FORK DATA CREATE ADDRS KEYS AUTHS     standard and minimum transaction gas
  trace   CODE GAS CALLDATA READS HASHES COSTS STORAGE   run the model, printing every step

Byte strings are hex without a prefix and `-` when empty. Maps are `key=value,` lists. -/
open ChopCert

def fail {α} (m : String) : IO α := throw (IO.userError m)

def hexDigit (c : Char) : Option Nat :=
  if '0' ≤ c ∧ c ≤ '9' then some (c.toNat - 48)
  else if 'a' ≤ c ∧ c ≤ 'f' then some (c.toNat - 87) else none

def hexNat (s : String) : Option Nat :=
  if s == "-" then some 0
  else s.foldl (fun acc c => do return (← acc) * 16 + (← hexDigit c)) (some 0)

def need (what : String) : Option α → IO α
  | some a => pure a
  | none => fail s!"invalid {what}"

/-- Splitting the digits keeps parsing near linear for contracts at the 24 KiB limit. -/
partial def hexCode (cs : Array Char) (lo hi : Nat) : Option Nat :=
  if hi - lo ≤ 32 then
    (cs.extract lo hi).foldl (fun acc c => do return (← acc) * 16 + (← hexDigit c)) (some 0)
  else do
    let mid := (lo + hi) / 2
    return (← hexCode cs lo mid) <<< (4 * (hi - mid)) ||| (← hexCode cs mid hi)

def parseCode (s : String) : IO Code := do
  let cs := if s == "-" then #[] else s.toList.toArray
  if cs.size % 2 = 1 then fail "odd hex length"
  return ⟨cs.size / 2, ← need "bytecode" (hexCode cs 0 cs.size)⟩

def parseMap (s : String) : IO (List (String × Nat)) :=
  (s.splitOn ",").filter (fun e => e != "" && e != "-") |>.mapM fun e => do
    match e.splitOn "=" with
    | [k, v] => return (k, ← need "map value" (hexNat v))
    | _ => fail "invalid map"

def toHex (width n : Nat) : String :=
  let d := String.ofList (Nat.toDigits 16 n)
  "".pushn '0' (width - d.length) ++ d

def memHex (m : Mem) (off size : Nat) : String :=
  String.join ((List.range size).map fun i => toHex 2 (m (off + i)).toNat)

def bound (code sel : String) : IO String := do
  let c ← parseCode code
  let s ← if sel == "-" then pure none
    else pure (some (BitVec.ofNat 256 (← need "selector" (hexNat sel))))
  match certify c s 20000 200000 with
  | .ok b => return s!"ok {b.gas} {if b.reverts then "may-revert" else "never-reverts"}"
  | .error e => return s!"none {e}"

def dests (code : String) : IO String := do
  let c ← parseCode code
  let m := jumpMask c
  return ",".intercalate ((List.range c.size).filter m.testBit |>.map toString)

def txgas (fork data create addrs keys auths : String) : IO String := do
  let rules ← match fork with
    | "prague" => pure Tx.prague
    | "cancun" | "shanghai" => pure Tx.cancun
    | _ => fail "unknown fork"
  let c ← parseCode data
  let t : Tx.Tx := {
    data := (List.range c.size).map fun i => BitVec.ofNat 8 (c.byte i)
    create := create == "1"
    addresses := ← need "count" addrs.toNat?
    keys := ← need "count" keys.toNat?
    auths := ← need "count" auths.toNat? }
  return s!"{Tx.standard rules t} {Tx.minimum rules t}"

partial def steps (c : Code) (mask : Nat) (env : Env) (out : IO.FS.Stream) (s : State) : IO Unit := do
  out.putStrLn s!"step {s.pc} {s.gas} {" ".intercalate (s.stack.map fun w => toHex 1 w.toNat)}"
  match step c mask env s with
  | .next s' => steps c mask env out s'
  | .halt h s' =>
    let data := match h with
      | .ret o n => "return " ++ memHex s'.mem o n
      | .revert o n => "revert " ++ memHex s'.mem o n
      | .stop => "stop"
      | .fault => "fault"
    out.putStrLn s!"halt {s'.gas} {data}"

def trace (out : IO.FS.Stream) (code gas calldata reads hashes costs storage : String) : IO Unit := do
  let c ← parseCode code
  let input ← parseCode calldata
  let reads ← parseMap reads
  let hashes ← parseMap hashes
  let costs ← parseMap costs
  let storage ← parseMap storage
  let price (n : Nat) : Nat := (costs.lookup (toHex 1 n)).getD 0
  let env : Env := {
    read := fun op => BitVec.ofNat 256 ((reads.lookup (toHex 1 op)).getD 0)
    calldata := fun o => BitVec.ofNat 256 <|
      (List.range 32).foldl (fun acc i => acc * 256 + input.byte (o.toNat + i)) 0
    hash := fun m o n => BitVec.ofNat 256 ((hashes.lookup (memHex m o n)).getD 0)
    sloadCost := fun n => min 2100 (price n)
    sstoreCost := fun n => min 22100 (price n)
    sload_le := fun _ => Nat.min_le_left ..
    sstore_le := fun _ => Nat.min_le_left .. }
  let slots : Word → Word := fun k =>
    BitVec.ofNat 256 ((storage.lookup (toHex 1 k.toNat)).getD 0)
  steps c (jumpMask c) env out (initial (← need "gas" gas.toNat?) slots)

def main (args : List String) : IO Unit := do
  let input ← IO.getStdin
  let output ← IO.getStdout
  repeat
    let line ← input.getLine
    if line.isEmpty then break
    let fields := line.trimAscii.toString.splitOn " "
    match args, fields with
    | ["bound"], [c, s] => output.putStrLn (← bound c s)
    | ["dests"], [c] => output.putStrLn (← dests c)
    | ["txgas"], [f, d, c, a, k, t] => output.putStrLn (← txgas f d c a k t)
    | ["trace"], [c, g, i, r, h, p, s] => trace output c g i r h p s
    | _, _ => fail "usage: chopcert bound|dests|txgas|trace"
