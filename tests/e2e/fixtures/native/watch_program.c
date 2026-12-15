#include <stdio.h>
#include <unistd.h>

/* Global counter mutated in a loop: a hardware watchpoint set on
 * &g_counter must fire when the increment writes to it. */
int g_counter = 0;

int main(void) {
  for (int i = 0; i < 1000000; i++) {
    g_counter += 1;
  }
  printf("g_counter=%d\n", g_counter);
  return 0;
}
