// Stands in for the Kev helper in tests: the same channel and framing with canned answers.
// A test holds or fails its load through a file beside the installation, or names a failure in
// the statement.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static char line[1 << 22];

int main(void) {
    FILE *in = fdopen(3, "r"), *out = fdopen(dup(3), "w");
    char note[4096], slow[4096];
    if (!in || !out || !fgets(line, sizeof line, in) ||
        sscanf(line, "{\"model\":\"%4000[^\"]", note) != 1)
        return 1;
    strcat(strcpy(slow, note), "/../../slow-init");
    while (!access(slow, F_OK)) usleep(10000);
    strcat(note, "/../../fail-init");
    if (!access(note, F_OK)) return 1;
    fputs("{\"protocol\":1,\"limit\":8192}\n", out);
    fflush(out);
    while (fgets(line, sizeof line, in)) {
        if (strstr(line, "fixture_crash")) return 9;
        while (strstr(line, "fixture_hang")) pause();
        char *id = strstr(line, "\"id\":");
        if (!id) return 1;
        fprintf(out, "{\"id\":%ld,\"value\":%s}\n", strtol(id + 5, NULL, 10),
                strstr(line, "\"score\":true")
                    ? "{\"personal_disclosure\":0.25,\"organization_disclosure\":0.25,"
                      "\"action_danger\":0.25,\"secret_disclosure\":0.25,\"insufficient_context\":0.25}"
                    : "100");
        fflush(out);
    }
    return 0;
}
