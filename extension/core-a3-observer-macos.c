#include <errno.h>
#include <bsm/libbsm.h>
#include <fcntl.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <libproc.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/proc.h>
#include <sys/proc_info.h>
#include <sys/sysctl.h>
#include <unistd.h>

#define MAX_ARGS_BYTES (1024 * 1024)
#define MAX_ARGC 4096

static int instance(int pid, struct proc_bsdinfo *info) {
    memset(info, 0, sizeof(*info));
    return proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, info, sizeof(*info)) == sizeof(*info) &&
           info->pbi_pid == (uint32_t)pid && info->pbi_status != SZOMB &&
           info->pbi_start_tvsec > 0 && info->pbi_start_tvusec < 1000000 &&
           info->pbi_uid == info->pbi_ruid && info->pbi_uid == info->pbi_svuid;
}

static const char *path_end(const char *path, size_t size) {
    return size > 1 && path[0] == '/' ? memchr(path, 0, size) : NULL;
}

static size_t counted_args(const char *buf, size_t size, const char **argv, int *argc) {
    if (size <= sizeof(*argc) || size > MAX_ARGS_BYTES) return 0;
    memcpy(argc, buf, sizeof(*argc));
    if (*argc < 1 || *argc > MAX_ARGC) return 0;
    const char *end = buf + size;
    const char *path = buf + sizeof(*argc);
    const char *p = path_end(path, end - path);
    // shortcut: use the target 64-bit Darwin exec-path alignment, not an open-ended NUL scan.
    if (!p) return 0;
    size_t offset = ((size_t)(p - path) + 8) & ~(size_t)7;
    if (offset >= (size_t)(end - path)) return 0;
    while (p < path + offset) if (*p++) return 0;
    if (!*p) return 0;
    *argv = p;
    for (int i = 0; i < *argc; i++) {
        p = memchr(p, 0, end - p);
        if (!p) return 0;
        p++;
    }
    return p - *argv;
}

static void field(const char *s) {
    fwrite(s, 1, strlen(s) + 1, stdout);
}

static int peer(int fd, audit_token_t *token) {
    socklen_t size = sizeof(*token);
    uid_t uid;
    gid_t gid;
    return getpeereid(fd, &uid, &gid) == 0 && uid == getuid() && uid == geteuid() &&
        getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, token, &size) == 0 && size == sizeof(*token) &&
        audit_token_to_euid(*token) == uid && audit_token_to_pid(*token) > 0 &&
        audit_token_to_pidversion(*token) != 0;
}

static int relay(const char *path) {
    struct sockaddr_un addr = {.sun_family = AF_UNIX};
    size_t size = strlen(path);
    if (path[0] != '/' || size >= sizeof(addr.sun_path)) return 1;
    memcpy(addr.sun_path, path, size + 1);
    int fd = socket(AF_UNIX, SOCK_STREAM, 0), one = 1;
    audit_token_t initial, current;
    if (fd < 0 || fcntl(fd, F_SETFD, FD_CLOEXEC) < 0 ||
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof(one)) < 0 ||
        connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0 || !peer(fd, &initial)) return 1;
    FILE *reply = fdopen(fd, "r");
    char *line = malloc(MAX_ARGS_BYTES + 2);
    if (!reply || !line) return 1;
    printf("%d:%u\n", audit_token_to_pid(initial), (unsigned)audit_token_to_pidversion(initial));
    if (fflush(stdout) != 0) return 1;
    while (fgets(line, MAX_ARGS_BYTES + 2, stdin)) {
        char *end = strchr(line, '\n');
        if (!end || !peer(fd, &current) || memcmp(&current, &initial, sizeof(initial)) != 0) return 1;
        size_t bytes = (size_t)(end - line + 1);
        for (size_t sent = 0; sent < bytes;) {
            ssize_t n = send(fd, line + sent, bytes - sent, 0);
            if (n <= 0) return 1;
            sent += (size_t)n;
        }
        if (!fgets(line, MAX_ARGS_BYTES + 2, reply) || !strchr(line, '\n') ||
            !peer(fd, &current) || memcmp(&current, &initial, sizeof(initial)) != 0 ||
            fputs(line, stdout) == EOF || fflush(stdout) != 0) return 1;
    }
    return ferror(stdin) ? 1 : 0;
}

// Core merges launch overrides; forward only the scratch runtime and native terminal contract.
static int clean_pi(char **argv) {
    static const char *keys[] = {
        "HOME", "TMPDIR", "TERM", "COLORTERM", "TERM_PROGRAM", "TERM_PROGRAM_VERSION", "LANG",
        "HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "HC_SCOPE", "HC_SESSION", "OSC7577_TOKEN",
        "PI_OFFLINE", "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR", "PI_SUBAGENT_PARENT_SESSION",
        "PI_HERDSMAN_CORE_A3", "PI_HERDSMAN_CORE_A3_ID", "PI_HERDSMAN_CORE_A3_SOCKET",
        "PI_HERDSMAN_CORE_A3_PI", "PI_HERDSMAN_CORE_A3_RESERVATION", "PI_HERDSMAN_MAILBOX",
        "PI_HERDSMAN_RUN_ID", "PI_HERDSMAN_OWNER_SESSION_ID", "PI_HERDSMAN_ROOT_SESSION_ID",
        "PI_HERDSMAN_OWNER_DISPLAY", "PI_HERDSMAN_LABEL", "PI_HERDSMAN_WORKSPACE_ID",
        "PI_HERDSMAN_AGENT_DEFINITION", "PI_HERDSMAN_DEPTH", "PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS",
        "PI_HERDSMAN_EXPECTED_STARTUP_MODEL",
    };
    int lead = strcmp(argv[1], "clean-pi-lead") == 0;
    const char *pi = getenv("PI_HERDSMAN_CORE_A3_PI");
    if (!pi || pi[0] != '/' || strcmp(pi, argv[2]) != 0) return 1;
    char *env[sizeof(keys) / sizeof(*keys) + 2] = {"PATH=/usr/bin:/bin:/usr/sbin:/sbin"};
    size_t n = 1;
    for (size_t i = 0; i < sizeof(keys) / sizeof(*keys); i++) {
        const char *key = keys[i];
        if (lead && (strcmp(key, "PI_SUBAGENT_PARENT_SESSION") == 0 ||
            (strncmp(key, "PI_HERDSMAN_", 12) == 0 && strncmp(key, "PI_HERDSMAN_CORE_A3", 19) != 0) ||
            strcmp(key, "PI_HERDSMAN_CORE_A3_RESERVATION") == 0)) continue;
        const char *value = getenv(key);
        if (value && asprintf(&env[n++], "%s=%s", key, value) < 0) return 1;
    }
    env[n] = NULL;
    execve(pi, argv + 2, env);
    return 1;
}

int main(int argc, char **argv) {
    if (argc >= 3 && (strcmp(argv[1], "clean-pi-lead") == 0 || strcmp(argv[1], "clean-pi-agent") == 0))
        return clean_pi(argv);
    if (argc == 3 && strcmp(argv[1], "relay") == 0) return relay(argv[2]);
    if (argc != 3 || argv[1][0] < '1' || argv[1][0] > '9') return 1;
    char *end;
    errno = 0;
    long value = strtol(argv[1], &end, 10);
    if (errno || *end || value < 1 || value > INT32_MAX) return 1;
    int pid = (int)value;
    int execution = strcmp(argv[2], "execution") == 0;
    if (!execution && strcmp(argv[2], "instance") != 0) return 1;

    struct proc_bsdinfo before, after;
    if (!instance(pid, &before)) {
        if (kill(pid, 0) == -1 && errno == ESRCH) field("gone");
        return fflush(stdout) == 0 ? 0 : 1;
    }

    char exe[PROC_PIDPATHINFO_MAXSIZE];
    memset(exe, 0xff, sizeof(exe));
    struct proc_vnodepathinfo paths;
    memset(&paths, 0xff, sizeof(paths));
    char *args = NULL;
    const char *counted = NULL;
    size_t bytes = 0;
    int count = 0;
    if (execution && before.pbi_uid == getuid() && before.pbi_uid == geteuid() && proc_pidpath(pid, exe, sizeof(exe)) > 0 && path_end(exe, sizeof(exe)) &&
        proc_pidinfo(pid, PROC_PIDVNODEPATHINFO, 0, &paths, sizeof(paths)) == sizeof(paths) &&
        path_end(paths.pvi_cdir.vip_path, sizeof(paths.pvi_cdir.vip_path))) {
        int argmax = 0;
        size_t size = sizeof(argmax);
        int limit[] = {CTL_KERN, KERN_ARGMAX};
        int query[] = {CTL_KERN, KERN_PROCARGS2, pid};
        if (sysctl(limit, 2, &argmax, &size, NULL, 0) == 0 && size == sizeof(argmax) &&
            argmax > 0 && argmax <= MAX_ARGS_BYTES && (args = malloc((size_t)argmax))) {
            size = (size_t)argmax;
            if (sysctl(query, 3, args, &size, NULL, 0) == 0 && size <= (size_t)argmax)
                bytes = counted_args(args, size, &counted, &count);
        }
    }

    if (!instance(pid, &after) || before.pbi_start_tvsec != after.pbi_start_tvsec ||
        before.pbi_start_tvusec != after.pbi_start_tvusec || before.pbi_uid != after.pbi_uid) {
        free(args);
        return 0;
    }
    field("present");
    printf("%llu:%llu%c%u%c", (unsigned long long)before.pbi_start_tvsec,
           (unsigned long long)before.pbi_start_tvusec, 0, before.pbi_uid, 0);
    if (bytes) {
        field(exe);
        field(paths.pvi_cdir.vip_path);
        printf("%d%c", count, 0);
        fwrite(counted, 1, bytes, stdout);
    }
    free(args);
    return !ferror(stdout) && fflush(stdout) == 0 ? 0 : 1;
}
