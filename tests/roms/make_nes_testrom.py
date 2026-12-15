#!/usr/bin/env python3
"""Write a tiny NES test program of our own.

The program fills the screen with a checkerboard, changes its two colours
every frame from a frame counter and from the buttons held on controller 1,
and plays a square tone whose pitch follows the same two values. That is
enough for a frontend test to tell whether picture, sound and input reach the
core and whether two runs with the same input give the same frames.

It is an NROM cartridge image (mapper 0, 16 KiB of program, 8 KiB of tiles)
assembled by the few lines below, so the tests need no game of anyone else's.

usage: make_nes_testrom.py <output.nes>

SPDX-License-Identifier: MIT
"""
import sys

ORIGIN = 0xC000


class Assembler:
    """Just enough 6502 for this file: absolute, immediate, zero page, branches."""

    def __init__(self):
        self.code = bytearray()
        self.labels = {}
        self.fixups = []  # (offset, label, kind)

    def here(self):
        return ORIGIN + len(self.code)

    def label(self, name):
        self.labels[name] = self.here()

    def emit(self, *values):
        self.code.extend(values)

    def absolute(self, opcode, address):
        if isinstance(address, str):
            self.fixups.append((len(self.code) + 1, address, 'abs'))
            address = 0
        self.emit(opcode, address & 0xFF, address >> 8)

    def branch(self, opcode, name):
        self.fixups.append((len(self.code) + 1, name, 'rel'))
        self.emit(opcode, 0)

    def link(self):
        for offset, name, kind in self.fixups:
            target = self.labels[name]
            if kind == 'abs':
                self.code[offset] = target & 0xFF
                self.code[offset + 1] = target >> 8
            else:
                distance = target - (ORIGIN + offset + 1)
                assert -128 <= distance <= 127, name
                self.code[offset] = distance & 0xFF
        return bytes(self.code)


def program():
    a = Assembler()
    LDA_IMM, LDX_IMM, LDY_IMM = 0xA9, 0xA2, 0xA0
    STA_ABS, STX_ABS, LDA_ABS, BIT_ABS, JMP_ABS = 0x8D, 0x8E, 0xAD, 0x2C, 0x4C
    STA_ZP, LDA_ZP, INC_ZP, ROL_ZP, EOR_ZP = 0x85, 0xA5, 0xE6, 0x26, 0x45

    a.label('reset')
    a.emit(0x78, 0xD8)                    # SEI, CLD
    a.emit(LDX_IMM, 0x40)
    a.absolute(STX_ABS, 0x4017)           # no frame interrupt from the sound chip
    a.emit(LDX_IMM, 0xFF, 0x9A, 0xE8)     # stack at $01FF; X = 0
    a.absolute(STX_ABS, 0x2000)           # no interrupt at vertical blank yet
    a.absolute(STX_ABS, 0x2001)           # picture off
    a.absolute(STX_ABS, 0x4010)
    a.emit(LDA_IMM, 0x00, STA_ZP, 0x00, STA_ZP, 0x01)

    # The picture chip needs two vertical blanks before it accepts writes.
    a.absolute(BIT_ABS, 0x2002)
    for name in ('wait1', 'wait2'):
        a.label(name)
        a.absolute(BIT_ABS, 0x2002)
        a.branch(0x10, name)              # BPL

    # Name table 0: every cell shows tile 0. 4 x 256 writes cover its 1024 bytes.
    a.emit(LDA_IMM, 0x20)
    a.absolute(STA_ABS, 0x2006)
    a.emit(LDA_IMM, 0x00)
    a.absolute(STA_ABS, 0x2006)
    a.emit(LDY_IMM, 0x04, LDX_IMM, 0x00)
    a.label('fill')
    a.absolute(STA_ABS, 0x2007)
    a.emit(0xE8)                          # INX
    a.branch(0xD0, 'fill')                # BNE
    a.emit(0x88)                          # DEY
    a.branch(0xD0, 'fill')

    # Colours 0 to 3 of the background.
    a.emit(LDA_IMM, 0x3F)
    a.absolute(STA_ABS, 0x2006)
    a.emit(LDA_IMM, 0x00)
    a.absolute(STA_ABS, 0x2006)
    for colour in (0x0F, 0x21, 0x16, 0x30):
        a.emit(LDA_IMM, colour)
        a.absolute(STA_ABS, 0x2007)

    # Square channel 1: half duty, constant full volume.
    a.emit(LDA_IMM, 0x01)
    a.absolute(STA_ABS, 0x4015)
    a.emit(LDA_IMM, 0xBF)
    a.absolute(STA_ABS, 0x4000)
    a.emit(LDA_IMM, 0xFD)
    a.absolute(STA_ABS, 0x4002)
    a.emit(LDA_IMM, 0x08)
    a.absolute(STA_ABS, 0x4003)

    # Interrupt at each vertical blank; background on, left column included.
    a.emit(LDA_IMM, 0x80)
    a.absolute(STA_ABS, 0x2000)
    a.emit(LDA_IMM, 0x0A)
    a.absolute(STA_ABS, 0x2001)
    a.label('forever')
    a.absolute(JMP_ABS, 'forever')

    # Once per frame.
    a.label('vblank')
    # Controller 1 into $00, one button per bit: A B Select Start Up Down Left Right.
    a.emit(LDA_IMM, 0x01)
    a.absolute(STA_ABS, 0x4016)
    a.emit(STA_ZP, 0x00)
    a.emit(0x4A)                          # LSR A: A = 0
    a.absolute(STA_ABS, 0x4016)
    a.label('read')
    a.absolute(LDA_ABS, 0x4016)
    a.emit(0x4A)                          # the button goes to carry
    a.emit(ROL_ZP, 0x00)
    a.branch(0x90, 'read')                # BCC: until the marker bit falls out
    a.emit(INC_ZP, 0x01)                  # the frame counter

    # Colour 1 follows the frame counter and buttons A and B; colour 2 the
    # other six buttons.
    a.emit(LDA_ZP, 0x00, 0x4A, 0x4A, 0x4A, 0x4A, 0x4A, 0x4A, STA_ZP, 0x02)   # A and B in bits 1 and 0
    a.emit(LDA_IMM, 0x3F)
    a.absolute(STA_ABS, 0x2006)
    a.emit(LDA_IMM, 0x01)
    a.absolute(STA_ABS, 0x2006)
    a.emit(LDA_ZP, 0x01, 0x4A, 0x4A, EOR_ZP, 0x02, 0x29, 0x3F)   # frame / 4, six bits
    a.absolute(STA_ABS, 0x2007)
    a.emit(LDA_ZP, 0x00, 0x29, 0x3F)
    a.absolute(STA_ABS, 0x2007)
    # Leave the address and the scroll at the top left of name table 0.
    a.emit(LDA_IMM, 0x00)
    a.absolute(STA_ABS, 0x2006)
    a.absolute(STA_ABS, 0x2006)
    a.absolute(STA_ABS, 0x2005)
    a.absolute(STA_ABS, 0x2005)
    a.emit(LDA_IMM, 0x80)
    a.absolute(STA_ABS, 0x2000)

    # The pitch follows both.
    a.emit(LDA_ZP, 0x01, EOR_ZP, 0x00)
    a.absolute(STA_ABS, 0x4002)
    a.emit(0x40)                          # RTI

    a.label('ignore')
    a.emit(0x40)

    code = a.link()
    image = bytearray([0xFF]) * 0x4000
    image[:len(code)] = code
    for offset, name in ((0x3FFA, 'vblank'), (0x3FFC, 'reset'), (0x3FFE, 'ignore')):
        address = a.labels[name]
        image[offset] = address & 0xFF
        image[offset + 1] = address >> 8
    return bytes(image)


def tiles():
    """Tile 0 is a checkerboard of colours 1 and 2; the other tiles are blank."""
    data = bytearray(0x2000)
    for row in range(8):
        low = 0xF0 if row < 4 else 0x0F    # colour bit 0
        data[row] = low
        data[8 + row] = low ^ 0xFF         # colour bit 1: the other squares
    return bytes(data)


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    header = bytes([0x4E, 0x45, 0x53, 0x1A, 1, 1, 0, 0]) + bytes(8)
    with open(sys.argv[1], 'wb') as handle:
        handle.write(header + program() + tiles())


if __name__ == '__main__':
    main()
