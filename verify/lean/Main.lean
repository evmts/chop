import Chop.Gas

def main : IO Unit := do
  let input ← IO.getStdin
  let output ← IO.getStdout
  repeat
    let line ← input.getLine
    if line.isEmpty then break
    let fields := (line.trimAscii.toString.splitOn " ").map String.toNat?
    match fields with
    | [some z, some n, some c, some a, some k, some t] =>
        if c > 1 then throw (IO.userError "invalid creation flag")
        output.putStrLn (toString (Chop.pragueGas z n c a k t))
    | _ => throw (IO.userError "expected six decimal natural numbers")
