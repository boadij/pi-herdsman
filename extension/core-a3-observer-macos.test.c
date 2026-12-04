// Synthetic framing fixtures; never call a kernel observation API.
#define main observer_main
#include "core-a3-observer-macos.c"
#undef main
#include <assert.h>

static size_t fixture(int argc, const char *body, size_t size, const char **argv, char *out) {
    char buf[128];
    int count;
    assert(size <= sizeof(buf) - sizeof(argc));
    memcpy(buf, &argc, sizeof(argc));
    memcpy(buf + sizeof(argc), body, size);
    const char *parsed = NULL;
    size_t result = counted_args(buf, sizeof(argc) + size, &parsed, &count);
    if (result) {
        memcpy(out, parsed, result);
        *argv = out;
    }
    return result;
}

int main(void) {
    const char *argv = NULL;
    char out[128];
    const char body[] = "/pi\0\0\0\0\0/pi with space\0\0A=\"B\"\0SECRET=value";
    assert(fixture(3, body, sizeof(body), &argv, out) == sizeof("/pi with space\0\0A=\"B\""));
    assert(memcmp(argv, "/pi with space\0\0A=\"B\"", sizeof("/pi with space\0\0A=\"B\"")) == 0);
    assert(fixture(1, "/pi\0\0/pi", sizeof("/pi\0\0/pi"), &argv, out) == 0);
    assert(fixture(1, "/pi\0/pi", sizeof("/pi\0/pi") - 1, &argv, out) == 0);
    assert(fixture(2, "/pi\0\0\0\0\0\0/pi", sizeof("/pi\0\0\0\0\0\0/pi"), &argv, out) == 0);
    assert(fixture(4097, body, sizeof(body), &argv, out) == 0);
    assert(fixture(0, body, sizeof(body), &argv, out) == 0);
    return 0;
}
