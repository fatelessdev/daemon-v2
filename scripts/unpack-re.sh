#!/bin/sh
# Unzips the Factory and Droid reverse-engineering records in place
# (references/re/factory-re/, references/re/droid-re/; git ignores both).
# Files already there are kept.
set -e
cd "$(dirname "$0")/../references/re"
for zip in factory-re.zip droid-re.zip; do
  unzip -q -n "$zip"
done
