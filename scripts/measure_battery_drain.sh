#!/bin/bash
# measure_battery_drain.sh — real battery drain numbers, not estimates.
#
# Run ON BATTERY (unplugged). Samples the battery gauge every 20s and prints average watts and
# %/hr of the 72Wh pack. Run it twice to compare states:
#   1. with "Keep awake now" ON in JuniorEar (screen off: hit ⌃⌘Q or let the display sleep)
#   2. with it OFF right before the Mac would sleep (baseline is trickier — sleep pauses the
#      script, so the ON-state number is the one that matters; sleep itself is <1%/hr).
#
# Usage: ./scripts/measure_battery_drain.sh [minutes]   (default 15)

MIN=${1:-15}
N=$((MIN * 3))
echo "Sampling every 20s for ${MIN}m — put the Mac in the state you want to measure."
ioreg -rn AppleSmartBattery | awk '/"ExternalConnected" =/{if ($3=="Yes") {print "⚠️  You are on AC — unplug first for a real measurement."; exit 1}}'

SUM=0; CNT=0
for i in $(seq 1 "$N"); do
  # Amperage is a signed value stored unsigned; awk converts. Discharge = negative mA.
  READ=$(ioreg -rn AppleSmartBattery | awk '
    /"Amperage" =/{a=$3}
    /"Voltage" =/{v=$3}
    END{
      if (a > 9.2e18) a = a - 1.8446744073709552e19
      printf "%.2f", (-a/1000.0) * (v/1000.0)
    }')
  SUM=$(echo "$SUM $READ" | awk '{print $1+$2}')
  CNT=$((CNT+1))
  printf "\r%3d/%d   now: %s W   " "$i" "$N" "$READ"
  sleep 20
done

echo ""
echo "$SUM $CNT" | awk '{avg=$1/$2; printf "Average draw: %.2f W  ≈  %.1f%%/hr of the 72Wh battery  ≈  %.1f hours runtime\n", avg, avg/72*100, 72/avg}'
