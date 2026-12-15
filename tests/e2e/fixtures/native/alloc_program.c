#include <stdlib.h>
#include <string.h>
#include <stdio.h>

/* Allocation-heavy fixture used by the DHAT / heaptrack perf e2e tests. */
int main(void) {
    for (int i = 0; i < 2000; i++) {
        void *p = malloc(128);
        if (p != NULL) {
            memset(p, i & 0xff, 128);
        }
    }
    void *keep = malloc(4096);
    if (keep != NULL) {
        printf("allocated %p\n", keep);
        free(keep);
    }
    return 0;
}
