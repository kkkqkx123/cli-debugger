#include <stdlib.h>
#include <string.h>
#include <stdio.h>

/* Library-call-heavy fixture used by the ltrace (syscall.library) e2e test.
 * Runs long enough to be attached to, and repeatedly calls libc (snprintf). */
int main(void) {
    char buf[128];
    for (long i = 0; i < 50000000L; i++) {
        snprintf(buf, sizeof(buf), "value=%ld", i);
        void *p = malloc(64);
        if (p != NULL) {
            memset(p, 0, 64);
            free(p);
        }
    }
    return 0;
}
