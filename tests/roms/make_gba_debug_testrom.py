#!/usr/bin/env python3
"""Write a tiny Game Boy Advance program that exercises what a debugger finds
hard: interrupts, a processor that waits for them, DMA, and calls.

  irq  The vertical and horizontal blank interrupts are on, the processor
       waits for them (BIOS call 2, Halt), and the handler, after it
       acknowledges, calls a loop of 256 turns, longer than a line takes: the
       next horizontal blank interrupt comes while it runs, and is pending,
       masked, when it returns. A debugger that tests the interrupts when it reads the
       status register makes that interrupt fire at the wrong time. The
       interrupts come one after the other from the first on, and the
       processor never reaches the wait.
  dma  DMA 3 copies the line counter to 0x02000000 at every horizontal blank,
       while the processor waits for the vertical blank interrupt alone: the
       DMA's writes all happen while the processor waits, in the events that
       end the frame. The handler calls a function that counts frames at
       0x03000000, a write of the processor's own. After each wait the
       processor makes calls: one in ARM state, which calls another and
       returns by loading the program counter from the stack; and one into
       Thumb code, by setting the link register and jumping (mov lr, pc; bx
       r0), which calls a Thumb function with a long branch (bl, two halves)
       and returns to ARM state through a register (pop {r0}; bx r0).

Their functions return in the ways a program does: bx lr, a load of the
program counter from the stack, a pop and a bx. The call stack at them,
followed from the start (the kit's RL_CALL), innermost first: in irq, the
handler's loop (0x0800011c) is a call of the handler's, inside the BIOS's
call of the handler, inside the interrupt; in dma, the ARM leaf and the
Thumb leaf (0x0800013c, 0x08000180) are two calls deep, and the handler's
count (0x08000160) is that call, the BIOS's call of the handler, the
vertical blank interrupt, the BIOS's call of its Halt, and the Halt's
software interrupt.

Each is a 1 KiB cartridge image: the 192-byte header, then code given as
the words it assembles to (a Thumb instruction as the halfword it is, two
for a long branch). As with make_gba_testrom.py, the header leaves out the
logo a console compares before it starts a cartridge.

usage: make_gba_debug_testrom.py irq|dma <output.gba>

SPDX-License-Identifier: MIT
"""
import sys

CODE = 0xC0    # the program starts right after the header
SIZE = 0x400   # the image, padded with 0xFF

# The code dma runs after each wait: the calls, from `loop` on, in its ARM
# code; then THUMB, its Thumb code.
def calls(loop, thumb_func, arm_func):
    """The ARM words of the loop after the wait, at `loop`."""
    def bl(at, to):
        return 0xEB000000 | (((to - at - 8) >> 2) & 0xFFFFFF)
    def b(at, to):
        return 0xEA000000 | (((to - at - 8) >> 2) & 0xFFFFFF)
    return [
        (0xEF020000, '%x swi 0x20000              Halt: wait for an interrupt' % loop),
        (bl(loop + 4, arm_func), '%x bl 0x%x                  a call in ARM state' % (loop + 4, arm_func)),
        (0xE28F004D, '%x add r0, pc, #0x4d        the Thumb function at 0x%x, its bit 0 set' % (loop + 8, thumb_func)),
        (0xE1A0E00F, '%x mov lr, pc               where it returns: the b below' % (loop + 12)),
        (0xE12FFF10, '%x bx r0                    a call into Thumb code' % (loop + 16)),
        (b(loop + 20, loop), '%x b 0x%x' % (loop + 20, loop)),
        (0xE92D4010, '%x push {r4, lr}            the ARM function' % (loop + 24)),
        (0xEB000000, '%x bl 0x%x                  it calls the ARM leaf' % (loop + 28, loop + 36)),
        (0xE8BD8010, '%x pop {r4, pc}             returns by loading the program counter' % (loop + 32)),
        (0xE2844001, '%x add r4, r4, #1           the ARM leaf' % (loop + 36)),
        (0xE12FFF1E, '%x bx lr' % (loop + 40)),
    ]

THUMB = [
    (0xB500, 'push {lr}                  the Thumb function'),
    (0xF000, 'bl                         a long branch, first half'),
    (0xF803, 'bl                         second half: the Thumb leaf, 6 bytes on'),
    (0xBC01, 'pop {r0}'),
    (0x4700, 'bx r0                      back to ARM state'),
    (0x46C0, 'nop'),
    (0x3501, 'add r5, #1                 the Thumb leaf'),
    (0x4770, 'bx lr'),
]

# The words, with the address each lands at and what it does. The handler's
# address is taken relative to the program counter, which reads 8 bytes ahead
# of the instruction in ARM state.
PROGRAMS = {
    'irq': [
        (0xE3A00301, 'c0  mov r0, #0x04000000      the I/O registers'),
        (0xE28F1030, 'c4  add r1, pc, #0x30        the handler, at 0xfc'),
        (0xE3A02403, 'c8  mov r2, #0x03000000'),
        (0xE2822C7F, 'cc  add r2, r2, #0x7f00'),
        (0xE28220FC, 'd0  add r2, r2, #0xfc        0x03007ffc, where the BIOS finds the handler'),
        (0xE5821000, 'd4  str r1, [r2]'),
        (0xE3A03018, 'd8  mov r3, #0x18'),
        (0xE1C030B4, 'dc  strh r3, [r0, #4]        DISPSTAT: vertical and horizontal blank interrupts'),
        (0xE3A03003, 'e0  mov r3, #3'),
        (0xE2802C02, 'e4  add r2, r0, #0x200'),
        (0xE1C230B0, 'e8  strh r3, [r2]            IE: both'),
        (0xE3A03001, 'ec  mov r3, #1'),
        (0xE5823008, 'f0  str r3, [r2, #8]         IME: on'),
        (0xEF020000, 'f4  swi 0x20000              Halt: wait for an interrupt'),
        (0xEAFFFFFD, 'f8  b 0xf4'),
        (0xE3A00301, 'fc  handler: mov r0, #0x04000000'),
        (0xE2800C02, '100 add r0, r0, #0x200'),
        (0xE1D010B2, '104 ldrh r1, [r0, #2]        IF: what is pending'),
        (0xE1C010B2, '108 strh r1, [r0, #2]        acknowledged'),
        (0xE52DE004, '10c push {lr}'),
        (0xEB000001, '110 bl 0x11c                 the loop'),
        (0xE49DE004, '114 pop {lr}'),
        (0xE12FFF1E, '118 bx lr'),
        (0xE3A02C01, '11c mov r2, #0x100'),
        (0xE2522001, '120 subs r2, r2, #1          a loop of 256'),
        (0x1AFFFFFD, '124 bne 0x120'),
        (0xE12FFF1E, '128 bx lr'),
    ],
    'dma': [
        (0xE3A00301, 'c0  mov r0, #0x04000000      the I/O registers'),
        (0xE28F1078, 'c4  add r1, pc, #0x78        the handler, at 0x144'),
        (0xE3A02403, 'c8  mov r2, #0x03000000'),
        (0xE2822C7F, 'cc  add r2, r2, #0x7f00'),
        (0xE28220FC, 'd0  add r2, r2, #0xfc        0x03007ffc, where the BIOS finds the handler'),
        (0xE5821000, 'd4  str r1, [r2]'),
        (0xE3A03000, 'd8  mov r3, #0'),
        (0xE1C030B0, 'dc  strh r3, [r0]            DISPCNT: 0'),
        (0xE2803006, 'e0  add r3, r0, #6'),
        (0xE58030D4, 'e4  str r3, [r0, #0xd4]      DMA3SAD: VCOUNT, the line counter'),
        (0xE3A03402, 'e8  mov r3, #0x02000000'),
        (0xE58030D8, 'ec  str r3, [r0, #0xd8]      DMA3DAD: 0x02000000'),
        (0xE3A034A3, 'f0  mov r3, #0xa3000000'),
        (0xE3833840, 'f4  orr r3, r3, #0x400000'),
        (0xE3833001, 'f8  orr r3, r3, #1'),
        (0xE58030DC, 'fc  str r3, [r0, #0xdc]      DMA3CNT: one halfword at each horizontal blank, again and again, both addresses fixed'),
        (0xE3A03008, '100 mov r3, #8'),
        (0xE1C030B4, '104 strh r3, [r0, #4]        DISPSTAT: the vertical blank interrupt'),
        (0xE3A03001, '108 mov r3, #1'),
        (0xE2802C02, '10c add r2, r0, #0x200'),
        (0xE1C230B0, '110 strh r3, [r2]            IE: the vertical blank'),
        (0xE5823008, '114 str r3, [r2, #8]         IME: on'),
    ] + calls(0x118, 0x174, 0x130) + [
        (0xE3A00301, '144 handler: mov r0, #0x04000000'),
        (0xE2800C02, '148 add r0, r0, #0x200'),
        (0xE3A01001, '14c mov r1, #1'),
        (0xE1C010B2, '150 strh r1, [r0, #2]        IF: the vertical blank acknowledged'),
        (0xE52DE004, '154 push {lr}'),
        (0xEB000000, '158 bl 0x160                 the count'),
        (0xE49DF004, '15c pop {pc}                 returns by loading the program counter'),
        (0xE3A02403, '160 mov r2, #0x03000000'),
        (0xE5921000, '164 ldr r1, [r2]'),
        (0xE2811001, '168 add r1, r1, #1'),
        (0xE5821000, '16c str r1, [r2]             frames counted at 0x03000000'),
        (0xE12FFF1E, '170 bx lr'),
    ],
}

# Where each program's Thumb code starts, right after its ARM code: irq has
# none.
THUMB_AT = {'irq': None, 'dma': 0x174}


def header(title):
    """The 192 bytes every cartridge starts with."""
    data = bytearray(CODE)
    # The processor starts here: a branch to the program, past the header.
    data[0:4] = (0xEA000000 | (CODE - 8) >> 2).to_bytes(4, 'little')
    # 0x004 to 0x09F hold the logo a console compares; it is not ours, so it stays zero.
    data[0xA0:0xAC] = title.ljust(12, b'\0')   # title
    data[0xAC:0xB0] = b'ZRLD'                   # game code
    data[0xB0:0xB2] = b'00'                     # maker code: none
    data[0xB2] = 0x96                           # fixed value
    # 0xBD makes the bytes 0xA0 to 0xBD add up to -0x19.
    data[0xBD] = -(sum(data[0xA0:0xBD]) + 0x19) & 0xFF
    return bytes(data)


def main():
    if len(sys.argv) != 3 or sys.argv[1] not in PROGRAMS:
        sys.exit(__doc__)
    kind = sys.argv[1]
    arm = PROGRAMS[kind]
    # Each word lands where its comment says, and the Thumb code right after.
    for index, (_, comment) in enumerate(arm):
        assert int(comment.split()[0], 16) == CODE + 4 * index, comment
    code = b''.join(word.to_bytes(4, 'little') for word, _ in arm)
    if THUMB_AT[kind]:
        assert CODE + 4 * len(arm) == THUMB_AT[kind]
        code += b''.join(half.to_bytes(2, 'little') for half, _ in THUMB)
    assert CODE + len(code) <= SIZE
    image = bytearray([0xFF]) * SIZE
    image[:CODE] = header(b'RL DEBUG ' + kind.upper().encode())
    image[CODE:CODE + len(code)] = code
    with open(sys.argv[2], 'wb') as handle:
        handle.write(image)


if __name__ == '__main__':
    main()
