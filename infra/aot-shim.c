// Preloaded into Bun AOT executables on the Lambdas too small for them, by infra/build.ts. Only
// symbols from GLIBC_2.2.5 so it loads on Lambda's glibc 2.34.
//
// Once at startup, the AOT runtime maps a 256 MB table without MAP_NORESERVE and aborts if that
// fails. A Lambda with no more RAM than that refuses the whole mapping up front: the kernel's
// overcommit check turns down any one mapping larger than RAM and swap together, although only the
// pages the table uses ever get memory. Map anything that big as a reservation instead: at least
// as large as the smallest Lambda, it could never be committed in full there anyway.
//
// Bun 1.5's AOT loader no longer calls mincore(), which Lambda's seccomp filter fails with EPERM,
// so the shim no longer answers for it.
#define _DEFAULT_SOURCE
#include <stddef.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <unistd.h>

#define RESERVE_FROM_BYTES ((size_t)128 << 20)

void* mmap(void* address, size_t length, int protection, int flags, int fd, off_t offset)
{
    if (length >= RESERVE_FROM_BYTES && (protection & PROT_WRITE)
        && (flags & (MAP_PRIVATE | MAP_ANONYMOUS)) == (MAP_PRIVATE | MAP_ANONYMOUS))
        flags |= MAP_NORESERVE;
    return (void*)syscall(SYS_mmap, address, length, protection, flags, fd, offset);
}

// The executable imports both names; on 64-bit glibc they're the same function.
void* mmap64(void* address, size_t length, int protection, int flags, int fd, off_t offset)
{
    return mmap(address, length, protection, flags, fd, offset);
}
