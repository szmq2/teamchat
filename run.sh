#!/bin/sh
set -eu
exec node server.js 2>&1 &
