#!/usr/bin/env bash
set -euo pipefail

# Share and connect through QR codes with the real CLI, NetworkManager and a
# hostapd access point, over two simulated radios (mac80211_hwsim).
#
# Needs: network-manager hostapd dnsmasq-base qrencode iw, plus the kernel's
# mac80211_hwsim module. It loads a kernel module and reconfigures
# NetworkManager, so run it only in a disposable VM or CI runner.
if [[ $(uname -s) != Linux || $EUID -ne 0 || ${QR_WIFI_DISPOSABLE_VM:-} != 1 ]]; then
  printf 'Run as root in a disposable Linux VM with QR_WIFI_DISPOSABLE_VM=1.\n' >&2
  exit 1
fi
cli=$(realpath "${1:?usage: test-linux-wifi-radio.sh path/to/qr-wifi}")
export LC_ALL=C.UTF-8
work=$(mktemp -d)
fail() {
  printf 'FAIL: %s\n' "$*" >&2
  cat "$work"/*.log >&2 2>/dev/null || true
  exit 1
}
cleanup() {
  kill "$(cat "$work/hostapd.pid" 2>/dev/null)" "$(cat "$work/dnsmasq.pid" 2>/dev/null)" 2>/dev/null || true
  ip netns del qrwifi-ap 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT
trap 'printf "FAIL: command on line %s\n" "$LINENO" >&2' ERR

# NetworkManager manages the simulated client radio only.
mkdir -p /etc/NetworkManager/conf.d
modprobe -r mac80211_hwsim 2>/dev/null || true
modprobe mac80211_hwsim radios=2
udevadm settle
mapfile -t radios < <(for path in /sys/class/mac80211_hwsim/hwsim*/net/*; do basename "$path"; done)
[[ ${#radios[@]} -eq 2 ]] || fail "expected two simulated radios, found ${#radios[@]}"
ap=${radios[0]}
client=${radios[1]}
printf '[keyfile]\nunmanaged-devices=*,except:interface-name:%s\n' "$client" \
  > /etc/NetworkManager/conf.d/99-qr-wifi-radio-test.conf
# Distro defaults may mark every device unmanaged in a higher-priority file.
systemctl restart NetworkManager
nmcli device set "$client" managed yes

# The access point lives in its own network namespace, like a real router.
ip netns add qrwifi-ap
iw phy "$(cat "/sys/class/net/$ap/phy80211/name")" set netns name qrwifi-ap
ip -n qrwifi-ap addr add 10.99.0.1/24 dev "$ap"
ip -n qrwifi-ap link set "$ap" up

start_ap() { # ssid, hidden (0/1), extra hostapd lines
  kill "$(cat "$work/hostapd.pid" 2>/dev/null)" "$(cat "$work/dnsmasq.pid" 2>/dev/null)" 2>/dev/null || true
  sleep 0.5
  {
    printf 'interface=%s\ndriver=nl80211\nhw_mode=g\nchannel=1\n' "$ap"
    printf 'ssid2=%s\nutf8_ssid=1\nignore_broadcast_ssid=%s\n' "$(printf %s "$1" | od -An -tx1 | tr -d ' \n')" "$2"
    printf '%s\n' "${@:3}"
  } > "$work/hostapd.conf"
  ip netns exec qrwifi-ap hostapd -B -P "$work/hostapd.pid" -f "$work/hostapd.log" "$work/hostapd.conf" > /dev/null ||
    fail "hostapd did not start for $1"
  ip netns exec qrwifi-ap dnsmasq --conf-file=/dev/null --no-resolv --port=0 --interface="$ap" \
    --dhcp-range=10.99.0.10,10.99.0.50,5m --dhcp-option=3 --dhcp-option=6 \
    --dhcp-leasefile="$work/leases" --pid-file="$work/dnsmasq.pid"
}
scan() { # payload: the QR image comes from qrencode, not from our own encoder
  qrencode -s 8 -o "$work/scan.png" "$1"
  "$cli" --scan --image "$work/scan.png"
}
connected_ssid() { iw dev "$client" link | sed -n 's/^\tSSID: //p'; }
forget() {
  nmcli -t -f UUID,TYPE connection show | sed -n 's/:802-11-wireless$//p' | xargs -r nmcli connection delete uuid > /dev/null
}
payload_of() { sed -n 's/^Payload: //p'; }

joins() { # label, scanned payload, iw's SSID text, payload expected from --share
  scan "$2" > "$work/scan.log" 2>&1 || fail "$1: scan did not connect"
  [[ $(connected_ssid) == "$3" ]] || fail "$1: radio joined '$(connected_ssid)'"
  ip netns exec qrwifi-ap ping -c1 -W2 "$(ip -4 -o addr show "$client" | awk '{sub("/.*","",$4); print $4}')" > /dev/null ||
    fail "$1: access point cannot reach the client"
  "$cli" --list | grep -q '^\* ' || fail "$1: --list shows no active network"
  local shared
  shared=$("$cli" --share | payload_of)
  [[ $shared == "$4" ]] || fail "$1: shared '$shared'"
  # The payload we just shared must connect again, with no saved profile.
  forget
  scan "$shared" > "$work/scan.log" 2>&1 || fail "$1: shared QR did not reconnect"
  [[ $(connected_ssid) == "$3" ]] || fail "$1: shared QR joined '$(connected_ssid)'"
  forget
  printf 'ok: %s\n' "$1"
}

wpa2=(wpa=2 wpa_key_mgmt=WPA-PSK rsn_pairwise=CCMP)
wpa3=(wpa=2 wpa_key_mgmt=SAE rsn_pairwise=CCMP ieee80211w=2)

start_ap 'QR Open' 0
joins 'open network' 'WIFI:S:QR Open;T:nopass;P:;H:false;;' 'QR Open' 'WIFI:T:nopass;S:QR Open;;'

start_ap '카페;Guest' 0 "${wpa2[@]}" 'wpa_passphrase=p;a:s\s,"word"'
joins 'WPA2 with a Korean SSID and escaped password' \
  'WIFI:S:카페\;Guest;T:WPA;P:p\;a\:s\\s\,\"word\";H:false;;' \
  '\xec\xb9\xb4\xed\x8e\x98;Guest' \
  'WIFI:T:WPA;S:카페\;Guest;P:p\;a\:s\\s\,\"word\";;'

start_ap 'QR Hidden' 1 "${wpa2[@]}" wpa_passphrase=fixture-password
joins 'hidden WPA2 network' 'WIFI:S:QR Hidden;T:WPA;P:fixture-password;H:true;;' 'QR Hidden' \
  'WIFI:T:WPA;S:QR Hidden;P:fixture-password;H:true;;'

start_ap 'QR WPA3' 0 "${wpa3[@]}" wpa_passphrase=fixture-password
joins 'WPA3-only network from an Android SAE QR' 'WIFI:S:QR WPA3;T:SAE;P:fixture-password;;' 'QR WPA3' \
  'WIFI:T:WPA3;S:QR WPA3;P:fixture-password;;'
joins 'WPA3-only network from an iPhone WPA QR' 'WIFI:S:QR WPA3;T:WPA;P:fixture-password;;' 'QR WPA3' \
  'WIFI:T:WPA3;S:QR WPA3;P:fixture-password;;'

if scan 'WIFI:S:QR WPA3;T:WPA;P:wrong-password;;' > "$work/scan.log" 2>&1; then
  fail 'a wrong password reported success'
fi
[[ -z $(nmcli -t -f TYPE connection show | grep wireless) ]] || fail 'a wrong password left a saved profile'
printf 'ok: wrong password fails and leaves no profile\n'

scan 'WIFI:S:QR WPA3;T:SAE;P:fixture-password;;' > "$work/scan.log" 2>&1 || fail 'could not rejoin'
if scan 'WIFI:S:Not Here;T:WPA;P:fixture-password;;' > "$work/scan.log" 2>&1; then
  fail 'an absent network reported success'
fi
[[ $(connected_ssid) == 'QR WPA3' ]] || fail 'an absent network dropped the working connection'
printf 'ok: absent network fails and keeps the current connection\n'

for text in '카페' 'https://example.com'; do
  status=0
  scan "$text" > "$work/scan.log" 2>&1 || status=$?
  [[ $status -eq 1 ]] || fail "QR text '$text' exited with $status"
done
printf 'ok: other QR codes are rejected without a crash\n'
