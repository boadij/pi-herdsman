# Select the shipped config or a private copy with the allowlisted Designer environment.
configure_designer_sshd() {
  sshd_config=$1
  ipc=${DESIGNER_COMPANION_IPC:-}
  routes=${DESIGNER_CONTAINER_ROUTES-}
  if [ -n "$ipc" ]; then
    valid=true
    case "$ipc" in
      /|*[!a-zA-Z0-9_./-]*) valid=false ;;
      /*) ;;
      *) valid=false ;;
    esac
    case "$routes" in
      *[!a-z,]*) valid=false ;;
      '') ;;
      *)
        if ! printf '%s\n' "$routes" | grep -Eq '^(host|lan|tailscale)(,(host|lan|tailscale))*$'; then
          valid=false
        fi
        ;;
    esac
    if "$valid"; then
      sshd_config=$(mktemp "$2/designer-config.XXXXXX")
      designer_env="DESIGNER_COMPANION_IPC=$ipc"
      if [ "${DESIGNER_CONTAINER_ROUTES+x}" = x ]; then
        designer_env="$designer_env DESIGNER_CONTAINER_ROUTES=$routes"
      fi
      # OpenSSH uses the first SetEnv directive; extend the shipped one.
      sed "s|^SetEnv .*|& $designer_env|" "$1" > "$sshd_config"
    else
      printf '%s\n' 'Ignoring invalid Designer SSH environment.' >&2
    fi
  fi
}
