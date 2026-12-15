#include <stdio.h>

/* Pure arithmetic hot loop used by the perf annotate/script e2e tests.
 * All samples land in main() itself, so --symbol=main always yields
 * annotated source and instruction rows without libc frames drowning
 * out the fixture. */
volatile long sink = 0;

int main(void) {
    long acc = 0;
    for (long i = 0; i < 4000000000L; i++) {
        acc += (i * 31) ^ (acc >> 3);
        acc ^= (acc << 7) + i;
        if ((i & 0xFFFFF) == 0) {
            sink = acc;
        }
    }
    printf("%ld\n", acc);
    return 0;
}