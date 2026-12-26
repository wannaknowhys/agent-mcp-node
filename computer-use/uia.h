#ifndef MCP_UIA_H
#define MCP_UIA_H

#include <stddef.h>
#include "upstream-v0.1.0/json.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Handle one JSON-RPC frame whose method starts with "uia-".
   Builds the complete response into `out` (same convention as
   rpc_handle_frame). Returns 0 when a response was built. */
int uia_handle_frame(const char *buf, size_t len, Jsb *out);

#ifdef __cplusplus
}
#endif

#endif
