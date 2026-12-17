#!/usr/bin/env python3
"""Write a tiny Mega Drive test program of our own.

The program fills the screen with a checkerboard and changes its two colours
every frame, the first from a frame counter and the second from the buttons
held on controller 1, and plays a square tone whose pitch follows the same
two values. That is enough for a frontend test to tell whether picture, sound
and input reach the core and whether two runs with the same input give the
same frames.

It is a 64 KiB cartridge image with the standard header, assembled by the
few lines below, so the tests need no game of anyone else's. It takes no
interrupt: it waits for each vertical blank by reading the video chip's
status, and leaves the Z80 and the FM chip alone.

usage: make_md_testrom.py <output.md>

SPDX-License-Identifier: MIT
"""
import re
import sys

ROM_SIZE = 0x10000
CODE = 0x200  # the program starts after the vectors and the header

# The addresses the program reads and writes, by name.
NAMES = {
    'VIDEO_DATA': 0xC00000,     # the video chip's (VDP's) data port
    'VIDEO_CONTROL': 0xC00004,  # its control port: registers and addresses are written here, the status read
    'TONE_CHIP': 0xC00011,      # the square wave sound chip (the PSG, an SN76489)
    'VERSION': 0xA10001,      # its low four bits are the hardware revision
    'PAD_DATA': 0xA10003,     # controller 1
    'PAD_CONTROL': 0xA10009,  # which lines of controller 1 the console drives
    'LICENSE_CHECK': 0xA14000,  # TMSS: a console that has it waits until "SEGA" is written here
    'WORK_RAM': 0xFF0000,
    'FRAMES': 0xFF0000,       # the frame counter, a word
    'BUTTONS': 0xFF0002,      # the buttons held, a word: Start A C B Right Left Down Up
}

# The video chip's registers, in the order they are written. Registers 0 and
# 1 come first: until register 1 selects the Mega Drive's own mode, the chip
# ignores registers 11 to 23 and does not take an address given in two words.
VIDEO_REGISTERS = [
    (0, 0x04),   # no line interrupt, colours at full depth
    (1, 0x04),   # display off, no frame interrupt, no DMA, 28 rows, the Mega Drive's own mode
    (2, 0x30),   # plane A at $C000
    (3, 0x2C),   # window at $B000 (it is never shown)
    (4, 0x07),   # plane B at $E000
    (5, 0x78),   # sprite table at $F000
    (6, 0x00),
    (7, 0x00),   # the background is colour 0 of palette 0
    (8, 0x00),
    (9, 0x00),
    (10, 0xFF),  # line interrupt counter (the interrupt is off)
    (11, 0x00),  # the whole screen scrolls as one
    (12, 0x81),  # 40 cells wide (320 pixels), no interlace, no shadow
    (13, 0x3F),  # horizontal scroll table at $FC00
    (14, 0x00),
    (15, 0x02),  # the address moves on by 2 after each write
    (16, 0x01),  # planes of 64 by 32 cells
    (17, 0x00),  # no window
    (18, 0x00),
    (19, 0x00), (20, 0x00), (21, 0x00), (22, 0x00), (23, 0x00),  # DMA, unused
]

SIZE = {'b': 0, 'w': 1, 'l': 2}       # the size field of most instructions
MOVE_SIZE = {'b': 1, 'w': 3, 'l': 2}  # MOVE writes its size another way


class Assembler:
    """Just enough 68000 for this file, one instruction a line written the
    usual way: data and address registers, (an), (an)+, absolute long
    addresses, immediates, and branches with a word of displacement."""

    def __init__(self):
        self.code = bytearray()
        self.labels = {}
        self.fixups = []  # (offset of a displacement word, label)

    def here(self):
        return CODE + len(self.code)

    def label(self, name):
        self.labels[name] = self.here()

    def emit(self, *words):
        for word in words:
            self.code += (word & 0xFFFF).to_bytes(2, 'big')

    @staticmethod
    def number(text):
        if text in NAMES:
            return NAMES[text]
        return int(text[1:], 16) if text.startswith('$') else int(text)

    def operand(self, text, size):
        """The mode and register fields of one operand, and its extension words."""
        if re.fullmatch(r'[da][0-7]', text):
            return 'da'.index(text[0]), int(text[1]), []
        if m := re.fullmatch(r'\(a([0-7])\)(\+?)', text):
            return (3 if m[2] else 2), int(m[1]), []
        if text.startswith('#'):
            value = self.number(text[1:])
            if size == 'l':
                return 7, 4, [value >> 16, value]
            return 7, 4, [value & (0xFF if size == 'b' else 0xFFFF)]
        address = self.number(text)
        return 7, 1, [address >> 16, address]  # absolute long

    def __call__(self, line):
        """Assembles one instruction, such as 'move.w #$8F02,(a1)'."""
        mnemonic, _, rest = line.partition(' ')
        name, _, size = mnemonic.partition('.')
        args = [arg.strip() for arg in rest.split(',')] if rest.strip() else []
        if name == 'move':
            sm, sr, sx = self.operand(args[0], size)
            dm, dr, dx = self.operand(args[1], size)
            self.emit(MOVE_SIZE[size] << 12 | dr << 9 | dm << 6 | sm << 3 | sr, *sx, *dx)
        elif name == 'moveq':
            self.emit(0x7000 | int(args[1][1]) << 9 | self.number(args[0][1:]) & 0xFF)
        elif name == 'lea':
            mode, reg, ext = self.operand(args[0], 'l')
            self.emit(0x41C0 | int(args[1][1]) << 9 | mode << 3 | reg, *ext)
        elif name in ('ori', 'andi', 'eori'):
            opcode = {'ori': 0x0000, 'andi': 0x0200, 'eori': 0x0A00}[name]
            data = self.operand(args[0], size)[2]
            mode, reg, ext = self.operand(args[1], size)
            self.emit(opcode | SIZE[size] << 6 | mode << 3 | reg, *data, *ext)
        elif name == 'btst':  # the bit's number as an immediate
            mode, reg, ext = self.operand(args[1], 'b')
            self.emit(0x0800 | mode << 3 | reg, self.number(args[0][1:]), *ext)
        elif name == 'addq':
            mode, reg, ext = self.operand(args[1], size)
            self.emit(0x5000 | (self.number(args[0][1:]) & 7) << 9 | SIZE[size] << 6 | mode << 3 | reg, *ext)
        elif name in ('lsl', 'lsr'):  # a data register, by an immediate count
            left = name == 'lsl'
            self.emit(0xE008 | (self.number(args[0][1:]) & 7) << 9 | left << 8 | SIZE[size] << 6 | int(args[1][1]))
        elif name in ('or', 'add'):  # the result goes to a data register
            opcode = {'or': 0x8000, 'add': 0xD000}[name]
            mode, reg, ext = self.operand(args[0], size)
            self.emit(opcode | int(args[1][1]) << 9 | SIZE[size] << 6 | mode << 3 | reg, *ext)
        elif name == 'eor':  # the source is a data register
            mode, reg, ext = self.operand(args[1], size)
            self.emit(0xB100 | int(args[0][1]) << 9 | SIZE[size] << 6 | mode << 3 | reg, *ext)
        elif name in ('bra', 'bne', 'beq', 'dbra'):
            opcode = {'bra': 0x6000, 'bne': 0x6600, 'beq': 0x6700, 'dbra': 0x51C8}[name]
            self.emit(opcode | (int(args[0][1]) if name == 'dbra' else 0))
            # The displacement is counted from the word that holds it.
            self.fixups.append((len(self.code), args[-1]))
            self.emit(0)
        elif name in ('nop', 'rte'):
            self.emit({'nop': 0x4E71, 'rte': 0x4E73}[name])
        else:
            raise ValueError(f'not in this assembler: {line}')

    def link(self):
        for offset, name in self.fixups:
            distance = self.labels[name] - (CODE + offset)
            assert -0x8000 <= distance <= 0x7FFF, name
            self.code[offset:offset + 2] = (distance & 0xFFFF).to_bytes(2, 'big')
        return bytes(self.code)


def program():
    a = Assembler()

    a.label('reset')
    # A console with TMSS (a hardware revision above 0) keeps the video chip
    # locked until the program writes "SEGA" to $A14000.
    a('move.b VERSION,d0')
    a('andi.b #$0F,d0')
    a('beq unlocked')
    a('move.l #$53454741,LICENSE_CHECK')
    a.label('unlocked')

    # The 64 KiB of work RAM to zero.
    a('lea WORK_RAM,a0')
    a('moveq #0,d0')
    a('move.w #$3FFF,d1')
    a.label('clear_ram')
    a('move.l d0,(a0)+')
    a('dbra d1,clear_ram')

    # The video chip. A read of its status forgets an address half written.
    a('lea VIDEO_DATA,a0')
    a('lea VIDEO_CONTROL,a1')
    a('move.w (a1),d1')
    for register, value in VIDEO_REGISTERS:
        a(f'move.w #${0x8000 | register << 8 | value:04X},(a1)')

    # All of its memory to zero, in long words: 64 KiB of tiles and tables,
    # the 64 colours, and the 40 vertical scroll values. Each command says
    # "write from address 0" to one of the three. The sprite table left at
    # zero holds one sprite, above the screen, and plane B shows nothing.
    for name, command, longs in (('vram', 0x40000000, 0x4000), ('cram', 0xC0000000, 32), ('vsram', 0x40000010, 20)):
        a(f'move.l #${command:08X},(a1)')
        a(f'move.w #${longs - 1:04X},d1')
        a.label(f'clear_{name}')
        a('move.l d0,(a0)')
        a(f'dbra d1,clear_{name}')

    # Tile 1, at $0020: a checkerboard of colours 1 and 2 in squares of four
    # pixels. A row is a long word, four bits a pixel, the leftmost first.
    a('move.l #$40200000,(a1)')
    for row in range(8):
        a(f'move.l #${0x11112222 if row < 4 else 0x22221111:08X},(a0)')

    # Plane A: tile 1, palette 0, in each of its 64 by 32 cells, two cells a
    # long word.
    a('move.l #$40000003,(a1)')
    a('move.l #$00010001,d0')
    a('move.w #$03FF,d1')
    a.label('fill_plane')
    a('move.l d0,(a0)')
    a('dbra d1,fill_plane')

    # The square wave chip: every channel silent, then channel 0 at a period
    # of 256, 4 dB below full volume. A byte with bit 7 set chooses a channel
    # and what to change; a byte without it carries the period's six high bits.
    a('lea TONE_CHIP,a2')
    for byte in (0x9F, 0xBF, 0xDF, 0xFF, 0x80, 0x10, 0x92):
        a(f'move.b #${byte:02X},(a2)')

    # Controller 1: the console drives the TH line, and leaves it high.
    a('move.b #$40,PAD_CONTROL')
    a('lea PAD_DATA,a3')
    a('move.b #$40,(a3)')

    a('move.w #$8144,(a1)')  # register 1 again: display on

    # Once per frame.
    a.label('frame')
    # Bit 3 of the status is set during the vertical blank: past the one in
    # progress, if any, then to the start of the next.
    a.label('in_blank')
    a('move.w (a1),d0')
    a('btst #3,d0')
    a('bne in_blank')
    a.label('in_picture')
    a('move.w (a1),d0')
    a('btst #3,d0')
    a('beq in_picture')

    # Controller 1. With TH high it answers C B Right Left Down Up in bits 5
    # to 0, with TH low Start and A in bits 5 and 4; a held button reads 0.
    a('move.b (a3),d0')
    a('move.b #$00,(a3)')
    a('nop')  # the controller's answer takes a moment to change
    a('nop')
    a('move.b (a3),d1')
    a('move.b #$40,(a3)')
    a('andi.w #$003F,d0')
    a('andi.w #$0030,d1')
    a('lsl.w #2,d1')
    a('or.w d1,d0')
    a('eori.w #$00FF,d0')  # a held button is now 1: Start A C B Right Left Down Up
    a('move.w d0,BUTTONS')
    a('addq.w #1,FRAMES')
    a('move.w FRAMES,d1')

    # Colour 1 follows the frame counter, colour 2 the buttons. A colour is
    # 0000BBB0GGG0RRR0: bits 0-2 of the value become its red, 3-5 its green,
    # 6-8 its blue, so the red of colour 1 changes every frame and each
    # button turns on a bit of colour 2.
    a('move.l #$C0020000,(a1)')  # colours from colour 1 on
    for value in ('d1', 'd0'):
        a(f'move.w {value},d2')
        a('add.w d2,d2')
        a('andi.w #$000E,d2')
        a(f'move.w {value},d3')
        a('lsl.w #2,d3')
        a('andi.w #$00E0,d3')
        a('or.w d3,d2')
        a(f'move.w {value},d3')
        a('lsl.w #3,d3')
        a('andi.w #$0E00,d3')
        a('or.w d3,d2')
        a('move.w d2,(a0)')

    # The pitch follows both: a period of 256 to 511, from 437 Hz down to
    # 219 Hz. Its low four bits go with the byte that chooses channel 0.
    a('eor.w d0,d1')
    a('andi.w #$00FF,d1')
    a('ori.w #$0100,d1')
    a('move.b d1,d2')
    a('andi.b #$0F,d2')
    a('ori.b #$80,d2')
    a('move.b d2,(a2)')
    a('lsr.w #4,d1')
    a('move.b d1,(a2)')
    a('bra frame')

    # Every other exception and interrupt.
    a.label('ignore')
    a('rte')

    return a.link(), a.labels


def header():
    """The 256 bytes at $100 that describe the cartridge; the checksum is set later."""
    fields = [
        b'SEGA MEGA DRIVE ',
        b'(C)RL'.ljust(16),
        b'RL TEST'.ljust(48),             # the name in Japan
        b'RL TEST'.ljust(48),             # the name elsewhere
        b'GM 00000000-00',
        bytes(2),                         # checksum
        b'J'.ljust(16),                   # a 3-button controller
        (0).to_bytes(4, 'big') + (ROM_SIZE - 1).to_bytes(4, 'big'),
        (0xFF0000).to_bytes(4, 'big') + (0xFFFFFF).to_bytes(4, 'big'),
        b' ' * 12,                        # no backup RAM
        b' ' * 12,                        # no modem
        b' ' * 40,
        b'JUE'.ljust(16),                 # Japan, the Americas, Europe
    ]
    data = b''.join(fields)
    assert len(data) == 0x100
    return data


def cartridge():
    code, labels = program()
    image = bytearray([0xFF]) * ROM_SIZE
    # The vectors: the stack pointer, where the program starts, then the
    # other 62 exceptions and interrupts.
    vectors = [0x00FFFE00, labels['reset']] + [labels['ignore']] * 62
    image[:0x100] = b''.join(v.to_bytes(4, 'big') for v in vectors)
    image[0x100:0x200] = header()
    image[CODE:CODE + len(code)] = code
    # The checksum is the sum of the words after the header.
    checksum = sum(int.from_bytes(image[i:i + 2], 'big') for i in range(0x200, ROM_SIZE, 2)) & 0xFFFF
    image[0x18E:0x190] = checksum.to_bytes(2, 'big')
    return bytes(image)


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    with open(sys.argv[1], 'wb') as handle:
        handle.write(cartridge())


if __name__ == '__main__':
    main()
