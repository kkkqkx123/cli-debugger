#include <stdio.h>
#include <unistd.h>

int compute(int n) {
  int total = 0;
  for (int i = 0; i < n; i++) {
    total += i;
  }
  return total;
}

int main(void) {
  int total = 0;
  for (int round = 0; round < 60; round++) {
    total += compute(100000);
    usleep(200000);
  }
  printf("total=%d\n", total);
  return 0;
}
