// What the helper gives up before it runs any Python. The test fixture shares it.
#include <pthread.h>
#include <stdint.h>
#include <sys/resource.h>
#include <unistd.h>

// Python or Metal can block for good, and then nothing reads the channel that the app closes.
// The system gives the process another parent as soon as the app is gone.
static void *leave_with_parent(void *parent) {
  while (getppid() == (pid_t)(intptr_t)parent) sleep(1);
  _exit(0);
}

static int confine(void) {
  // Nothing here needs a child process, and one could outlive the helper.
  const struct rlimit none = {0, 0};
  pid_t parent = getppid();
  pthread_t thread;
  return parent <= 1 || setrlimit(RLIMIT_NPROC, &none) != 0 ||
         pthread_create(&thread, NULL, leave_with_parent, (void *)(intptr_t)parent) != 0;
}
