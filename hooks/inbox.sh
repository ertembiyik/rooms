#!/bin/sh
# Hands the session what arrived in the room. Silent when `room` is not installed or no room was joined.
# ROOMS_HOOK=0 turns it off.
[ "${ROOMS_HOOK:-1}" = 0 ] && exit 0
command -v room > /dev/null 2>&1 || exit 0
exec room hook "$1"
