#!/usr/bin/env python3
"""Write a tiny Neo Geo Pocket Color test program of our own.

The program fills the screen with a checkerboard, changes its two colours
every frame, the first from a frame counter and the buttons held, the second
from the buttons alone, and plays a square tone whose pitch follows the same
value as the first colour. That is enough for a frontend test to tell whether
picture, sound and input reach the core and whether two runs with the same
input give the same frames.

It is a 64 KiB cartridge image for the colour console, assembled by the few
lines below, so the tests need no game of anyone else's. The main processor
(a TLCS-900/H) takes no interrupt: it waits for each vertical blank by reading
the video chip's status, and reads the buttons there, from the byte of work
RAM where the console keeps them, $6F82. On the console the start-up program
copies them there in its handler of the vertical blank interrupt, which this
program does not take; Beetle NeoPop runs a cartridge without that program
and puts them there itself at the start of each frame, which is the start of
the vertical blank. The tone comes from the sound chip (a T6W28), which the
sound processor (a Z80) drives: at start the main processor copies a program
of a few bytes into the 4 KiB the two share and starts it; once a frame it
leaves a value in the byte the two exchange and interrupts the Z80 (its NMI),
whose program sets the tone's pitch from it. The first frame is drawn while
the program fills the video memory; the colours and the tone start with the
second.

The header leaves out the line of text the console's start-up program
compares before it starts a cartridge, which is its maker's: those 28 bytes
stay zero. Beetle NeoPop starts the cartridge without that program and does
not compare them; it reads where the program starts and whether it is for
the colour console.

usage: make_ngp_testrom.py <output.ngc>

SPDX-License-Identifier: MIT
"""
import sys

ROM_SIZE = 0x10000  # 64 KiB, erased flash ($FF) past the program
ORIGIN = 0x200000   # where the cartridge appears to the main processor
START = ORIGIN + 0x40  # the program starts right after the header

# The addresses the main program reads and writes, by name. The hardware's
# own names are in the comments.
NAMES = {
    'WATCHDOG': 0x006F,          # WDCR: written $4E, the watchdog starts counting again; run out, it switches the console off
    'SOUND_CONTROL': 0x00B8,     # a word: $5555 runs the sound chip and the Z80, $AAAA stops both
    'SOUND_NMI': 0x00BA,         # a write interrupts the Z80 (its NMI)
    'SOUND_VALUE': 0x00BC,       # a byte both processors read and write; the Z80 finds it at $8000
    'FRAMES': 0x4000,            # the frame counter, in work RAM
    'BUTTONS': 0x4001,           # the buttons held this frame, as JOYPAD gives them
    'JOYPAD': 0x6F82,            # the buttons held, 1 each: Up Down Left Right A B Option in bits 0 to 6
    'Z80_MEMORY': 0x7000,        # the 4 KiB the Z80 sees at $0000
    'VIDEO_INTERRUPTS': 0x8000,  # bit 7: the vertical blank interrupts, bit 6: each line does
    'WINDOW_POSITION': 0x8002,   # WBA.H, WBA.V: where the window starts
    'WINDOW_SIZE': 0x8004,       # WSI.H, WSI.V: its width and height; outside it, one flat colour
    'VIDEO_STATUS': 0x8010,      # bit 6 is set during the vertical blank
    'PLANE_PRIORITY': 0x8030,    # bit 7: plane 2 in front of plane 1
    'PLANE1_SCROLL': 0x8032,     # S1SO.H, S1SO.V: plane 1's scroll
    'COLOUR1': 0x8282,           # plane 1's palette 0, colour 1: 0000 BBBB GGGG RRRR
    'COLOUR2': 0x8284,           # its colour 2
    'SPRITES': 0x8800,           # 64 sprites of four bytes
    'PLANE1_MAP': 0x9000,        # plane 1's map: 32 by 32 cells of a word
    'TILES': 0xA000,             # 512 tiles of 16 bytes
}

TILE = 1  # the checkerboard's tile

# The tile: eight rows of a word, two bits a pixel, the leftmost pixel in
# bits 15 and 14. The upper rows are four pixels of colour 1 and four of
# colour 2, the lower rows the other way round: tile after tile, a
# checkerboard of 4-pixel squares.
CHECKERBOARD = [0x55AA] * 4 + [0xAA55] * 4

# The sound processor's program and the pitch. The chip plays a square of
# 3072000 / (32 x period) Hz, the period ten bits; the program sets channel
# 0's to PITCH_BASE plus the value the main processor leaves each frame:
# from 1500 Hz for a value of 0 to 301 Hz for $FF.
PITCH_BASE = 0x40
SOUND_NMI_ENTRY = 0x0066  # where the Z80 goes on its NMI

# How the operands of an instruction are numbered in its opcode.
BYTE_REGISTERS = {name: n for n, name in enumerate(['w', 'a', 'b', 'c', 'd', 'e', 'h', 'l'])}
WORD_REGISTERS = {name: n for n, name in enumerate(['wa', 'bc', 'de', 'hl', 'ix', 'iy', 'iz', 'sp'])}
LONG_REGISTERS = {name: n for n, name in enumerate(['xwa', 'xbc', 'xde', 'xhl', 'xix', 'xiy', 'xiz', 'xsp'])}
CONDITIONS = {'z': 6, 't': 8, 'nz': 14}
SIZES = {'byte': 0, 'word': 1, 'long': 2}


class Assembler:
    """Just enough of the TLCS-900/H for this file, one instruction a line in
    Toshiba's notation: the registers by name, '$' before a hex number, a
    name of NAMES or a label where a number goes, '(...)' around an
    address, '(xhl+)' for an address in a register that moves on past the
    operand, and 'ldw' for a word written to memory. An instruction that
    names memory starts with the bytes that say where it is (the first of
    them also gives a read's size), then the operation."""

    # The operation that follows the address of memory read or written by
    # 'ld', by the register's size; the register's number is added.
    READ = {'byte': 0x20}
    WRITE = {'byte': 0x40, 'word': 0x50}

    def __init__(self):
        self.code = bytearray()
        self.labels = {}
        self.fixups = []  # (offset, label, kind): a jump's distance byte or a long address

    def here(self):
        return START + len(self.code)

    def label(self, name):
        assert name not in self.labels, name
        self.labels[name] = self.here()

    def emit(self, *values):
        self.code.extend(values)

    def number(self, text):
        if text in NAMES:
            return NAMES[text]
        return int(text[1:], 16) if text.startswith('$') else int(text)

    def operand(self, text):
        """An operand: ('byte' | 'word' | 'long', register), ('memory',
        address), ('moving', register), ('number', value) or ('label', name)."""
        if text in BYTE_REGISTERS:
            return 'byte', BYTE_REGISTERS[text]
        if text in WORD_REGISTERS:
            return 'word', WORD_REGISTERS[text]
        if text in LONG_REGISTERS:
            return 'long', LONG_REGISTERS[text]
        if text.startswith('(') and text.endswith('+)'):
            return 'moving', LONG_REGISTERS[text[1:-2]]
        if text.startswith('('):
            return 'memory', self.number(text[1:-1])
        if text in NAMES or text[0] == '$' or text[0].isdigit():
            return 'number', self.number(text)
        return 'label', text

    @staticmethod
    def address(first, kind, value, size):
        """The bytes that say where an operand in memory is: a first byte
        counted from 'first' ($C0 for a byte read, $F0 for a write of any
        size), then the address. An address below $100 takes one byte, one
        below $10000 two. For a register that moves on, its code in the
        register file, plus how far it moves: by the operand's size."""
        if kind == 'moving':
            return [first + 5, 0xE0 + 4 * value + SIZES[size]]
        if value < 0x100:
            return [first, value]
        assert value < 0x10000, hex(value)
        return [first + 1, value & 0xFF, value >> 8]

    def jump(self, opcode, target):
        """The opcode bytes, then a distance of one byte, counted from the
        next instruction."""
        self.emit(*opcode)
        self.fixups.append((len(self.code), target, 'relative'))
        self.emit(0)

    def __call__(self, line):
        """Assembles one instruction, such as 'ld a,(JOYPAD)' or 'djnz bc,fill'."""
        name, _, rest = line.partition(' ')
        args = [arg.strip() for arg in rest.split(',')] if rest.strip() else []
        kinds = [self.operand(arg) for arg in args]
        kind = [k for k, _ in kinds]
        value = [v for _, v in kinds]
        if name == 'ld' and kind == ['byte', 'number']:
            self.emit(0x20 + value[0], value[1])
        elif name == 'ld' and kind == ['word', 'number']:
            self.emit(0x30 + value[0], *value[1].to_bytes(2, 'little'))
        elif name == 'ld' and kind == ['long', 'number']:
            self.emit(0x40 + value[0], *value[1].to_bytes(4, 'little'))
        elif name == 'ld' and kind == ['long', 'label']:  # the address of a label
            self.emit(0x40 + value[0])
            self.fixups.append((len(self.code), value[1], 'address'))
            self.emit(0, 0, 0, 0)
        elif name == 'ld' and kind == ['byte', 'byte']:  # the source in the first byte
            self.emit(0xC8 + value[1], 0x88 + value[0])
        elif name == 'ld' and kind[0] == 'byte' and kind[1] in ('memory', 'moving'):
            self.emit(*self.address(0xC0, kind[1], value[1], 'byte'), self.READ['byte'] + value[0])
        elif name == 'ld' and kind[0] in ('memory', 'moving') and kind[1] in ('byte', 'word'):
            self.emit(*self.address(0xF0, kind[0], value[0], kind[1]), self.WRITE[kind[1]] + value[1])
        elif name == 'ld' and kind == ['memory', 'number'] and value[0] < 0x100:
            self.emit(0x08, value[0], value[1])
        elif name == 'ld' and kind == ['memory', 'number']:
            self.emit(*self.address(0xF0, 'memory', value[0], 'byte'), 0x00, value[1])
        elif name == 'ldw' and kind == ['memory', 'number'] and value[0] < 0x100:
            self.emit(0x0A, value[0], *value[1].to_bytes(2, 'little'))
        elif name == 'ldw' and kind == ['memory', 'number']:
            self.emit(*self.address(0xF0, 'memory', value[0], 'word'), 0x02, *value[1].to_bytes(2, 'little'))
        elif name == 'bit' and kind == ['number', 'memory']:  # the bit's number in the operation
            self.emit(*self.address(0xF0, 'memory', value[1], 'byte'), 0xC8 + value[0])
        elif name == 'inc' and kind == ['number', 'byte']:  # by 1 to 8, 8 written as 0
            assert 1 <= value[0] <= 8
            self.emit(0xC8 + value[1], 0x60 + (value[0] & 7))
        elif name == 'xor' and kind == ['byte', 'byte']:  # the source in the first byte
            self.emit(0xC8 + value[1], 0xD0 + value[0])
        elif name == 'cpl' and kind == ['byte']:
            self.emit(0xC8 + value[0], 0x06)
        elif name == 'sll' and kind == ['number', 'word']:  # shifted left, zeros in
            self.emit(0xD8 + value[1], 0xEE, value[0])
        elif name == 'djnz' and kind == ['word', 'label']:  # one less, and a jump unless it is zero
            self.jump([0xD8 + value[0], 0x1C], value[1])
        elif name == 'jr':  # a condition, or none for always
            condition = CONDITIONS[args[0]] if len(args) == 2 else CONDITIONS['t']
            self.jump([0x60 + condition], args[-1])
        else:
            raise ValueError(f'not in this assembler: {line}')

    def link(self):
        for offset, name, kind in self.fixups:
            target = self.labels[name]
            if kind == 'relative':
                distance = target - (START + offset + 1)
                assert -128 <= distance <= 127, name
                self.code[offset] = distance & 0xFF
            else:
                self.code[offset:offset + 4] = target.to_bytes(4, 'little')
        return bytes(self.code)


class SoundAssembler:
    """Just enough Z80 for the sound processor's program, one instruction a
    line written the usual way: '$' before a hex number, '(...)' around an
    address, the registers by name, and a label for a jump."""

    # The opcode for each mnemonic and its operands, and how many bytes of
    # number follow it.
    OPCODES = {
        ('ld', 'sp', 'n'): (0x31, 2),
        ('ld', 'a', 'n'): (0x3E, 1),
        ('ld', '(n)', 'a'): (0x32, 2),
        ('ld', 'a', '(n)'): (0x3A, 2),
        ('ld', 'b', 'a'): (0x47, 0),
        ('ld', 'a', 'b'): (0x78, 0),
        ('and', 'n'): (0xE6, 1),
        ('or', 'n'): (0xF6, 1),
        ('add', 'a', 'n'): (0xC6, 1),
        ('rrca',): (0x0F, 0),
        ('push', 'af'): (0xF5, 0),
        ('push', 'bc'): (0xC5, 0),
        ('pop', 'bc'): (0xC1, 0),
        ('pop', 'af'): (0xF1, 0),
        ('halt',): (0x76, 0),
    }

    def __init__(self):
        self.code = bytearray()
        self.labels = {}
        self.fixups = []  # (offset of a jump's distance byte, label)

    def here(self):
        return len(self.code)

    def label(self, name):
        self.labels[name] = self.here()

    def at(self, address):
        """Goes on at an address further on; the bytes skipped stay zero."""
        assert self.here() <= address
        self.code.extend(bytes(address - self.here()))

    def __call__(self, line):
        mnemonic, _, rest = line.partition(' ')
        args = [arg.strip() for arg in rest.split(',')] if rest.strip() else []
        if mnemonic == 'jr':  # a distance of one byte, counted from the next instruction
            self.code += bytes([0x18, 0])
            self.fixups.append((len(self.code) - 1, args[0]))
            return
        if mnemonic == 'retn':
            self.code += bytes([0xED, 0x45])
            return
        kinds, number = [], 0
        for arg in args:
            inner = arg.strip('()')
            if inner.startswith('$'):
                kinds.append('(n)' if arg.startswith('(') else 'n')
                number = int(inner[1:], 16)
            else:
                kinds.append(arg)
        opcode, size = self.OPCODES[(mnemonic, *kinds)]
        self.code += bytes([opcode]) + number.to_bytes(size, 'little')

    def link(self):
        for offset, name in self.fixups:
            distance = self.labels[name] - (offset + 1)
            assert -128 <= distance <= 127, name
            self.code[offset] = distance & 0xFF
        return bytes(self.code)


def sound_program():
    """The sound processor's program, from its address $0000 on."""
    s = SoundAssembler()

    # Its stack at the top of the 4 KiB it has.
    s('ld sp,$1000')

    # The chip's other channels silent, on both sides, then channel 0 at its
    # loudest. A byte with bit 7 set is 1 RRR DDDD: register R gets D; the
    # odd registers are the four channels' attenuations, 0 loudest, 15
    # silent. The left port ($4001) also takes the tones' periods; the right
    # port ($4000) the noise's settings.
    for command in (0xBF, 0xDF, 0xFF, 0x90):
        s(f'ld a,${command:02X}')
        s('ld ($4001),a')
        s('ld ($4000),a')

    # Nothing more to do until the main processor's NMI, after which it
    # waits again.
    s.label('wait')
    s('halt')
    s('jr wait')

    # Each frame: channel 0's period from the value the main processor
    # left at $8000. The low four bits go in a byte that names the register
    # (register 0, channel 0's period), the high six in a byte after it; the
    # chip goes on playing the tone it plays, at the new pitch.
    assert PITCH_BASE & 0x0F == 0
    s.at(SOUND_NMI_ENTRY)
    s('push af')
    s('push bc')
    s('ld a,($8000)')
    s('ld b,a')
    s('and $0F')
    s('or $80')
    s('ld ($4001),a')
    s('ld a,b')
    for _ in range(4):
        s('rrca')
    s('and $0F')
    s(f'add a,${PITCH_BASE >> 4:02X}')
    s('ld ($4001),a')
    s('pop bc')
    s('pop af')
    s('retn')
    return s.link()


def program():
    sound = sound_program()
    a = Assembler()

    # As the processor starts, the interrupts are masked: the program takes
    # none, and keeps the video chip from asking for them.
    a('ld (WATCHDOG),$4E')
    a('ld (VIDEO_INTERRUPTS),$00')
    a('ldw (SOUND_CONTROL),$AAAA')   # the sound chip and the Z80 stopped while the Z80's program is put in place
    a('ldw (FRAMES),$0000')          # the frame counter and the buttons start at 0

    # The window over the whole screen, plane 1 in front, not scrolled.
    a('ldw (WINDOW_POSITION),$0000')
    a('ldw (WINDOW_SIZE),$98A0')     # 160 by 152
    a('ld (PLANE_PRIORITY),$00')
    a('ldw (PLANE1_SCROLL),$0000')

    def fill(name, start, words, value):
        """A word written over and over from an address on."""
        a(f'ld xhl,${start:X}')
        a(f'ld bc,{words}')
        a(f'ld wa,${value:04X}')
        a.label(name)
        a('ld (xhl+),wa')
        a(f'djnz bc,{name}')

    def copy(name, source, target, count):
        """Bytes copied from the cartridge."""
        a(f'ld xhl,{source}')
        a(f'ld xde,${target:X}')
        a(f'ld bc,{count}')
        a.label(name)
        a('ld a,(xhl+)')
        a('ld (xde+),a')
        a(f'djnz bc,{name}')

    # No sprites: each takes four bytes, and one whose priority bits (bits
    # 3 and 4 of its second byte) are zero is not drawn.
    fill('clear_sprites', NAMES['SPRITES'], 0x80, 0x0000)
    copy('copy_tile', 'tile', NAMES['TILES'] + TILE * 16, 16)
    # Every cell of plane 1's map: the tile, palette 0, not flipped.
    fill('fill_map', NAMES['PLANE1_MAP'], 32 * 32, TILE)
    copy('copy_sound', 'sound', NAMES['Z80_MEMORY'], len(sound))
    a('ldw (SOUND_CONTROL),$5555')   # the sound chip on, and the Z80 from its address 0

    # Once a frame, at the start of the vertical blank: first a blank under
    # way ends, then the picture is drawn down to its last line.
    a.label('frame')
    a.label('in_blank')
    a('bit 6,(VIDEO_STATUS)')
    a('jr nz,in_blank')
    a.label('drawing')
    a('bit 6,(VIDEO_STATUS)')
    a('jr z,drawing')
    a('ld (WATCHDOG),$4E')           # once a frame, far more often than the watchdog needs

    a('ld a,(JOYPAD)')
    a('ld (BUTTONS),a')
    a('ld b,a')
    a('ld a,(FRAMES)')
    a('inc 1,a')
    a('ld (FRAMES),a')
    a('xor a,b')                     # the frame counter, with a bit flipped for each button held

    # The pitch follows it: the value to the Z80, then its NMI.
    a('ld (SOUND_VALUE),a')
    a('ld (SOUND_NMI),a')

    # Colour 1 is the value too, red in its low four bits, green in its
    # high four; colour 2 the buttons inverted, green in their low four
    # bits, blue in their high four. Blue is 0 in colour 1 and 8 or more in
    # colour 2: the two always differ.
    a('ld w,$00')
    a('ld (COLOUR1),wa')
    a('ld a,b')
    a('cpl a')
    a('sll 4,wa')
    a('ld (COLOUR2),wa')
    a('jr frame')

    a.label('tile')
    for row in CHECKERBOARD:
        a.emit(*row.to_bytes(2, 'little'))
    a.label('sound')
    a.emit(*sound)
    return a.link()


def header():
    """The 64 bytes at the start of the cartridge: who made it, where the
    processor starts, which program it is and for which console."""
    data = bytearray(0x40)
    # $00 to $1B hold the maker's line of text the console's start-up
    # program compares; it is not ours, so it stays zero.
    data[0x1C:0x20] = START.to_bytes(4, 'little')  # where the program starts
    # $20 and $21: the program's number in the maker's list, $22 its
    # version; none, so zero.
    data[0x23] = 0x10                              # a program for the colour console
    data[0x24:0x30] = b'RL TEST'.ljust(12)         # the title
    # $30 to $3F: reserved, zero.
    return bytes(data)


def cartridge():
    code = program()
    assert 0x40 + len(code) <= ROM_SIZE
    image = bytearray([0xFF]) * ROM_SIZE
    image[0:0x40] = header()
    image[0x40:0x40 + len(code)] = code
    return bytes(image)


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    with open(sys.argv[1], 'wb') as handle:
        handle.write(cartridge())


if __name__ == '__main__':
    main()
