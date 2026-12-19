---
name: riavvia-pannello
description: Riavvia server e icona del pannello multi di Mission Control (porta 8766) dopo un pull, una modifica a server.mjs/tray.ps1 o a mission-control.config.json, e controlla che ripartano giusti. Usala quando Marco chiede "riavvia il pannello", "fai ripartire l'icona", "applica la config" o dopo aver aggiornato il codice di multi/.
---

# Riavvia pannello (multi, porta 8766)

Il server (`node multi/server.mjs`) legge `mission-control.config.json` solo all'avvio: ogni modifica alla config o al codice
vuole un riavvio. L'icona (`tray.ps1`) avvia il server se non risponde.

## Passi (PowerShell)

1. Se hai cambiato la config, prima fanne una copia nello scratchpad (il file non è tracciato da git).
2. Ferma SOLO i processi del pannello, scelti per riga di comando:
   ```powershell
   Get-CimInstance Win32_Process | ? { $_.CommandLine -like '*tray.ps1*' -or ($_.Name -eq 'node.exe' -and $_.CommandLine -like '*multi*server.mjs*') } | % { Stop-Process -Id $_.ProcessId -Force -Confirm:$false }
   ```
   Se è cambiato solo `tray.ps1`, basta fermare l'icona (filtro `Name='powershell.exe'` + `*tray.ps1*`).
3. Riparti dal collegamento di Esecuzione automatica, così parte come al login:
   ```powershell
   Start-Sleep 1; Start-Process (Join-Path ([Environment]::GetFolderPath('Startup')) 'Mission Control.lnk'); Start-Sleep 25
   ```
4. Controlla:
   ```powershell
   Get-CimInstance Win32_Process | ? { $_.CommandLine -like '*tray.ps1*' -or ($_.Name -eq 'node.exe' -and $_.CommandLine -like '*multi*server.mjs*') } | select ProcessId,Name | ft -AutoSize | Out-String
   "progetti: " + ((Invoke-WebRequest http://127.0.0.1:8766/api/state -UseBasicParsing -TimeoutSec 60).Content | ConvertFrom-Json).projects.Count
   ```
   Giusto: un solo `powershell.exe` (icona), un solo `node.exe`, e il numero di progetti atteso.
5. Se hai toccato `scanExclude`, verifica che il percorso escluso non sia più in `projects[].root` e che gli altri ci siano ancora.

## Esempi (casa, dicembre 2026)
- 11/12, bmc-3fh: aggiunto `D:\Progetti` a scanExclude, riavvio, `/api/state` → 23 progetti, la scheda di D:\Progetti sparita, i progetti sotto ancora presenti.
- 18/12, pull fino a 9e8da75: riavvio dal collegamento, 1 icona + 1 node, 25 progetti.

## Errori comuni
- `D:\Progetti` è anche la radice di scansione: in scanExclude toglie solo la sua scheda grazie alla correzione 1345a70 (bmc-adq). Su codice più vecchio spariscono TUTTI i progetti: controlla prima che il codice in uso la contenga.
- Fermare processi `node` a caso: filtra sempre per `*multi*server.mjs*`. Sul PC girano altri node.
- Avviare `tray.ps1` a mano con un altro `-Port` o senza il collegamento: poi le icone diventano due. Conta sempre i processi alla fine.
- La prima `/api/state` dopo l'avvio può metterci decine di secondi (export dei tracker): usa `-TimeoutSec 60`, non concludere che è rotto al primo timeout.
- I nomi delle schede con suffisso `-2` dipendono dall'ordine di scansione: per escludere una cartella usa il percorso, non il nome della scheda.
