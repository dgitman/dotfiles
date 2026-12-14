# Shared lock for the daily career-ops-liveness and weekly career-ops-weekly launchd jobs. None of them runs while another holds it. Source this file, then:
#   career_ops_lock <label> [wait-minutes] || exit 0;  trap career_ops_unlock EXIT
# With no wait it returns 1 at once when another job holds the lock; with a wait it retries every 30 s for that long.
# The lock is a directory holding the owner's PID. A job that is killed (agent reload, SIGKILL) cannot clean up, so a
# lock whose owner is gone is taken over. (The trap is set by the caller: in zsh an EXIT trap set inside a function
# fires when the function returns.)
# The name is kept: the Claude desktop scheduled tasks check this path before writing.
CAREER_OPS_LOCK="${TMPDIR:-/tmp}/career-ops-automations.lock"
career_ops_lock() {
  local label=$1 deadline=$(( $(date +%s) + ${2:-0} * 60 )) owner busy
  while true; do
    if mkdir "$CAREER_OPS_LOCK" 2>/dev/null; then echo $$ > "$CAREER_OPS_LOCK/pid"; return 0; fi
    owner=$(cat "$CAREER_OPS_LOCK/pid" 2>/dev/null)
    if [ -n "$owner" ] && ps -p "$owner" -o command= 2>/dev/null | grep -qE 'bin/career-ops-(liveness|weekly)( |$)'; then
      busy="pid $owner: $(ps -p "$owner" -o command= | sed -E 's#.*/bin/##')"
    elif [ -z "$owner" ] && [ -z "$(find "$CAREER_OPS_LOCK" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then
      busy="another job is starting"
    else
      echo "$(date '+%Y-%m-%d %H:%M:%S') stale lock from a killed run (pid ${owner:-unknown}), taking over"
      rm -f "$CAREER_OPS_LOCK/pid"; rmdir "$CAREER_OPS_LOCK" 2>/dev/null; continue
    fi
    if [ "$(date +%s)" -ge "$deadline" ]; then
      echo; echo "===== $(date '+%Y-%m-%d %H:%M:%S') $label skipped: another career-ops job is running ($busy) ====="
      return 1
    fi
    sleep 30
  done
}
career_ops_unlock() { rm -f "$CAREER_OPS_LOCK/pid"; rmdir "$CAREER_OPS_LOCK" 2>/dev/null; }
