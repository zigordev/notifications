key="$HOME/.config/zigordev/firebase/zigordev-test.service-account.json"
if [ -z "${FCM_TEST_KEY:-}" ] && [ -r "$key" ]; then
  FCM_TEST_KEY="$(cat "$key")"
  export FCM_TEST_KEY
fi
exec "$@"
