#!/bin/sh
# Bump app version so installed home-screen apps pick up the new page
V=$(date +%s); echo $V > version.txt; sed -i "s/const APPV=\"[0-9]*\"/const APPV=\"$V\"/" index.html
