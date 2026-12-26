/* Dedicated local transport for the v0.1.0 operations. No TCP or respawn. */
#include "upstream-v0.1.0/cu.h"
#include <windows.h>
#include <sddl.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include "upstream-v0.1.0/rpc.h"
#include "uia.h"

static HANDLE parent, connected;
static volatile LONG64 active_req_start = 0;
#define REQUEST_WATCHDOG_MS 45000ULL

static DWORD WINAPI watch(LPVOID ignored) {
    HANDLE events[] = {parent, connected};
    if (WaitForMultipleObjects(2, events, FALSE, 30000) == WAIT_OBJECT_0 + 1) {
        for (;;) {
            if (WaitForSingleObject(parent, 1000) != WAIT_TIMEOUT) break;
            LONG64 start = InterlockedCompareExchange64(&active_req_start, 0, 0);
            if (start > 0 && (GetTickCount64() - (ULONGLONG)start) > REQUEST_WATCHDOG_MS) {
                ExitProcess(9);
            }
        }
    }
    ExitProcess(0);
}

/* Only the same Windows account, including its medium-integrity Node token. */
static HANDLE open_pipe(const char *name, BOOL *elevated) {
    HANDLE token, pipe = INVALID_HANDLE_VALUE;
    DWORD size;
    TOKEN_ELEVATION elevation;
    BYTE user[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE];
    LPWSTR sid = NULL;
    WCHAR acl[256];
    PSECURITY_DESCRIPTOR sd = NULL;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return pipe;
    if (!GetTokenInformation(token, TokenElevation, &elevation, sizeof(elevation), &size) ||
        !GetTokenInformation(token, TokenUser, user, sizeof(user), &size)) goto done;
    *elevated = elevation.TokenIsElevated != 0;
#ifndef MCP_PING_TEST
    if (!*elevated) goto done;
#endif
    if (!ConvertSidToStringSidW(((TOKEN_USER *)user)->User.Sid, &sid)) goto done;
    if (swprintf_s(acl, 256, L"D:P(A;;GA;;;%ls)S:(ML;;NW;;;ME)", sid) < 0) goto done;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(acl, SDDL_REVISION_1, &sd, NULL)) goto done;
    SECURITY_ATTRIBUTES sa = {sizeof(sa), sd, FALSE};
#ifdef MCP_PING_TEST
    // A restricted test token needs its default security descriptor. Ping only.
    sa.lpSecurityDescriptor = NULL;
#endif
    pipe = CreateNamedPipeA(name, PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
        PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
        1, 65536, 65536, 0, &sa);
done:
#ifdef MCP_PING_TEST
    if (pipe == INVALID_HANDLE_VALUE) fprintf(stderr, "pipe setup failed: %lu\n", GetLastError());
#endif
    if (sd) LocalFree(sd);
    if (sid) LocalFree(sid);
    CloseHandle(token);
    return pipe;
}

static BOOL transfer(HANDLE p, void *data, DWORD n, BOOL send) {
    BYTE *pos = (BYTE *)data;
    while (n) {
        DWORD count = 0;
        if (!(send ? WriteFile(p, pos, n, &count, NULL) : ReadFile(p, pos, n, &count, NULL))
            || !count) return FALSE;
        pos += count;
        n -= count;
    }
    return TRUE;
}

static BOOL reply(HANDLE p, char *data, size_t n) {
    DWORD len = (DWORD)n;
    return n && n <= 32 * 1024 * 1024 && transfer(p, &len, 4, TRUE) && transfer(p, data, len, TRUE);
}

int main(int argc, char **argv) {
    if (argc != 3 || !argv[1][0] || strspn(argv[1], "0123456789") != strlen(argv[1]) ||
        strlen(argv[2]) != 32 || strspn(argv[2], "0123456789abcdef") != 32) return 2;
    DWORD pid = strtoul(argv[1], NULL, 10), session, own;
    WCHAR image[32768];
    DWORD len = 32768;
    parent = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!parent || !QueryFullProcessImageNameW(parent, 0, image, &len) ||
        !wcsrchr(image, L'\\') || _wcsicmp(wcsrchr(image, L'\\'), L"\\node.exe") ||
        !ProcessIdToSessionId(pid, &session) || !ProcessIdToSessionId(GetCurrentProcessId(), &own) ||
        session != own || !own) return 3;
    char name[96], hello[120];
    sprintf_s(name, sizeof(name), "\\\\.\\pipe\\mcp-lin-%s", argv[2]);
    BOOL elevated = FALSE;
    HANDLE pipe = open_pipe(name, &elevated);
    if (pipe == INVALID_HANDLE_VALUE) return 4;
    connected = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!connected || !CreateThread(NULL, 0, watch, NULL, 0, NULL)) return 5;
    ULONG peer;
    if ((!ConnectNamedPipe(pipe, NULL) && GetLastError() != ERROR_PIPE_CONNECTED) ||
        !GetNamedPipeClientProcessId(pipe, &peer) || peer != pid ||
        WaitForSingleObject(parent, 0) != WAIT_TIMEOUT) return 6;
    SetEvent(connected);
    SetProcessDPIAware();
    sprintf_s(hello, sizeof(hello), "{\"pid\":%lu,\"version\":\"0.1.0\",\"elevated\":%s}",
        GetCurrentProcessId(), elevated ? "true" : "false");
    if (!reply(pipe, hello, strlen(hello))) return 7;
    while (transfer(pipe, &len, 4, FALSE) && len && len <= 262144) {
        char *buf = malloc((size_t)len + 1);
        if (!buf || !transfer(pipe, buf, len, FALSE)) { free(buf); break; }
        buf[len] = 0;
#ifdef MCP_PING_TEST
        const char *error = NULL;
        JsonValue *parsed = json_parse(buf, len, &error);
        const char *op = parsed ? json_as_str(json_get(parsed, "method")) : NULL;
        if (!op || strcmp(op, "ping")) return 8;
        json_free(parsed);
#endif
        Jsb out;
        jsb_init(&out);
        const char *derr = NULL;
        JsonValue *dparsed = json_parse(buf, len, &derr);
        const char *dop = dparsed ? json_as_str(json_get(dparsed, "method")) : NULL;
        InterlockedExchange64(&active_req_start, (LONG64)GetTickCount64());
        int rc = (dop && strncmp(dop, "uia-", 4) == 0)
                     ? uia_handle_frame(buf, len, &out)
                     : rpc_handle_frame(buf, len, &out);
        InterlockedExchange64(&active_req_start, 0);
        if (dparsed) json_free(dparsed);
        free(buf);
        BOOL ok = !rc && reply(pipe, out.buf, out.len);
        jsb_free(&out);
        if (!ok) break;
    }
    CloseHandle(pipe);
    return 0;
}
