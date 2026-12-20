#!/usr/bin/env python3
"""Write a tiny Game Boy Advance program that exercises what a debugger finds
hard: interrupts, a processor that waits for them, and DMA.

  irq  The vertical and horizontal blank interrupts are on, the processor
       waits for them (BIOS call 2, Halt), and the handler, after it
       acknowledges, runs a loop of 256 turns, longer than a line takes: the
       next horizontal blank interrupt comes while it runs, and is pending,
       masked, when it returns. A debugger that tests the interrupts when it reads the
       status register makes that interrupt fire at the wrong time.
  dma  DMA 3 copies the line counter to 0x02000000 at every horizontal blank,
       while the processor waits for the vertical blank interrupt alone: the
       DMA's writes all happen while the processor waits, in the events that
       end the frame. The handler counts frames at 0x03000000, a write of the
       processor's own.

Each is a 1 KiB cartridge image: the 192-byte header, then ARM code given as
the words it assembles to. As with make_gba_testrom.py, the header leaves out
the logo a console compares before it starts a cartridge.

usage: make_gba_debug_testrom.py irq|dma <output.gba>

SPDX-License-Identifier: MIT
"""
import sys

CODE = 0xC0    # the program starts right after the header
SIZE = 0x400   # the image, padded with 0xFF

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
        (0xE3A02C01, '10c mov r2, #0x100'),
        (0xE2522001, '110 subs r2, r2, #1          a loop of 256'),
        (0x1AFFFFFD, '114 bne 0x110'),
        (0xE12FFF1E, '118 bx lr'),
    ],
    'dma': [
        (0xE3A00301, 'c0  mov r0, #0x04000000      the I/O registers'),
        (0xE28F1054, 'c4  add r1, pc, #0x54        the handler, at 0x120'),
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
        (0xEF020000, '118 swi 0x20000              Halt: wait for an interrupt'),
        (0xEAFFFFFD, '11c b 0x118'),
        (0xE3A00301, '120 handler: mov r0, #0x04000000'),
        (0xE2800C02, '124 add r0, r0, #0x200'),
        (0xE3A01001, '128 mov r1, #1'),
        (0xE1C010B2, '12c strh r1, [r0, #2]        IF: the vertical blank acknowledged'),
        (0xE3A02403, '130 mov r2, #0x03000000'),
        (0xE5921000, '134 ldr r1, [r2]'),
        (0xE2811001, '138 add r1, r1, #1'),
        (0xE5821000, '13c str r1, [r2]             frames counted at 0x03000000'),
        (0xE12FFF1E, '140 bx lr'),
    ],
}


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
    code = b''.join(word.to_bytes(4, 'little') for word, _ in PROGRAMS[kind])
    # Each word lands where its comment says.
    for index, (_, comment) in enumerate(PROGRAMS[kind]):
        assert int(comment.split()[0], 16) == CODE + 4 * index, comment
    assert CODE + len(code) <= SIZE
    image = bytearray([0xFF]) * SIZE
    image[:CODE] = header(b'RL DEBUG ' + kind.upper().encode())
    image[CODE:CODE + len(code)] = code
    with open(sys.argv[2], 'wb') as handle:
        handle.write(image)


if __name__ == '__main__':
    main()
