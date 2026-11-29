#!/bin/sh
# Eén keer plakken in Terminal op de Mac. Haalt de testfoto's op, laat Apple ze lezen en
# zet de uitkomst in ~/Downloads/boekscanner-proef/apple-uitkomst.json. Installeert niets.
set -e
mkdir -p ~/Downloads/boekscanner-proef && cd ~/Downloads/boekscanner-proef
curl -sL https://github.com/jorb9000/Study-Book-scanner/archive/refs/heads/claude/project-thread-zdas6k.tar.gz | tar xz --strip-components=1
F=""; for n in k1 k3 k5 lamp-v23-p12 lamp-v23-p4 m010 m011 m013 meet-3 meet-3t meet-h meet-m meet-m2 spread-kolommen spread-kolommen-b; do F="$F tests/fixtures/$n.jpg"; done
osascript -l JavaScript tests/apple/lees.js $F
