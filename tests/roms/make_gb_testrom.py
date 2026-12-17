#!/usr/bin/env python3
"""Write a tiny Game Boy test program of our own.

The program fills the screen with a checkerboard, changes its two colours
every frame from a frame counter and from the buttons held, and plays a
square tone on sound channel 2 whose pitch follows the same two values. That
is enough for a frontend test to tell whether picture, sound and input reach
the core and whether two runs with the same input give the same frames.

It is a 32 KiB cartridge image with no mapper, for the original Game Boy,
assembled by the few lines below, so the tests need no game of anyone
else's. It takes no interrupt: it waits for each vertical blank by reading
the line the screen is drawing.

The header leaves out the logo picture the console's start-up program
compares before it starts a cartridge, which is someone else's: those 48
bytes stay zero. An emulator that starts the cartridge without that program
does not compare it, but mGBA tells a Game Boy image from other files by the
logo's first bytes, or by a GBX footer: 64 bytes after the image, in an open
format, that describe the cartridge. The file ends with one, so mGBA knows
it; Gambatte reads the 32 KiB and leaves the rest.

usage: make_gb_testrom.py <output.gb>

SPDX-License-Identifier: MIT
"""
import sys

ROM_SIZE = 0x8000   # two banks of 16 KiB, no mapper
ENTRY = 0x100       # where the processor starts when the start-up program is done
CODE = 0x150        # the program starts right after the header
MIX = 0x400         # the table of what the buttons do to the colours, on a 256-byte boundary

# The addresses the program reads and writes, by name. The hardware's own
# names are in the comments.
NAMES = {
    'BUTTONS': 0xFF00,          # P1: bits 5 and 4 choose a group of four buttons, bits 3 to 0 read it, 0 while held
    'TONE_SHAPE': 0xFF16,       # NR21: channel 2's duty and length
    'TONE_VOLUME': 0xFF17,      # NR22: channel 2's volume and its envelope
    'TONE_PITCH': 0xFF18,       # NR23: the low eight bits of channel 2's frequency
    'TONE_START': 0xFF19,       # NR24: restart, the length switch, the frequency's high three bits
    'SOUND_VOLUME': 0xFF24,     # NR50: the volume of each speaker
    'SOUND_OUTPUTS': 0xFF25,    # NR51: which channels reach each speaker
    'SOUND_SWITCH': 0xFF26,     # NR52: all sound on or off
    'DISPLAY_CONTROL': 0xFF40,  # LCDC: screen on or off, what it shows, where the tiles and the map are
    'SCROLL_Y': 0xFF42,         # SCY
    'SCROLL_X': 0xFF43,         # SCX
    'LINE': 0xFF44,             # LY: the line being drawn, 0 to 153; from 144 on, the vertical blank
    'SHADES': 0xFF47,           # BGP: the shade of each of the four background colours, two bits each
    'FRAMES': 0xFF80,           # the frame counter, in the high RAM
    'TILES': 0x8000,            # tile 0
    'MAP': 0x9800,              # the background map: 32 by 32 tile numbers
}

PITCH_HIGH = 6  # channel 2 plays 131072 / (2048 - pitch) Hz: from 256 Hz at pitch $600 to 510 Hz at $6FF

# What each button held does to the picture. The colours on screen are 1 and
# 2, and four bits of SHADES choose their shades: bits 2 and 3 colour 1, bits
# 4 and 5 colour 2. Each button flips its own pattern of those four bits, A,
# B, Select and Start one bit each, the four directions two neighbouring bits
# each, so no two buttons give the same picture. In the order the program
# keeps the buttons, from bit 0 to bit 7.
PATTERNS = [
    ('A', 0b0001), ('B', 0b0010), ('Select', 0b0100), ('Start', 0b1000),
    ('Right', 0b0011), ('Left', 0b0110), ('Up', 0b1100), ('Down', 0b1001),
]

# How the operands of an instruction are numbered in its opcode.
REGISTERS = {'b': 0, 'c': 1, 'd': 2, 'e': 3, 'h': 4, 'l': 5, '(hl)': 6, 'a': 7}
PAIRS = {'bc': 0, 'de': 1, 'hl': 2, 'sp': 3}
CONDITIONS = {'nz': 0, 'z': 1, 'nc': 2, 'c': 3}
ARITHMETIC = {'add': 0, 'adc': 1, 'sub': 2, 'sbc': 3, 'and': 4, 'xor': 5, 'or': 6, 'cp': 7}
ALONE = {'rrca': 0x0F, 'cpl': 0x2F, 'di': 0xF3}


class Assembler:
    """Just enough of the Game Boy's processor (the SM83) for this file, one
    instruction a line written the usual way: loads between registers, of
    numbers and through hl, the last 256 bytes of the address space through
    ldh, arithmetic on a, inc, dec, swap, and short jumps to labels."""

    def __init__(self):
        self.code = bytearray()
        self.labels = {}
        self.fixups = []  # (offset of a jump's distance byte, label)

    def here(self):
        return CODE + len(self.code)

    def label(self, name):
        self.labels[name] = self.here()

    def emit(self, *values):
        self.code.extend(values)

    @staticmethod
    def number(text):
        if text in NAMES:
            return NAMES[text]
        return int(text[1:], 16) if text.startswith('$') else int(text)

    def high_page(self, text):
        """The low byte of an address in $FF00 to $FFFF, written in brackets."""
        address = self.number(text.strip('()'))
        assert address >> 8 == 0xFF, text
        return address & 0xFF

    def __call__(self, line):
        """Assembles one instruction, such as 'ldh a,(LINE)' or 'jr nz,fill'."""
        name, _, rest = line.partition(' ')
        args = [arg.strip() for arg in rest.split(',')] if rest.strip() else []
        if name in ALONE:
            self.emit(ALONE[name])
        elif name == 'ld' and args == ['(hl+)', 'a']:  # store a at hl, then add 1 to hl
            self.emit(0x22)
        elif name == 'ld' and args[0] in REGISTERS and args[1] in REGISTERS:
            self.emit(0x40 | REGISTERS[args[0]] << 3 | REGISTERS[args[1]])
        elif name == 'ld' and args[0] in REGISTERS:
            self.emit(0x06 | REGISTERS[args[0]] << 3, self.number(args[1]))
        elif name == 'ld' and args[0] in PAIRS:
            value = self.number(args[1])
            self.emit(0x01 | PAIRS[args[0]] << 4, value & 0xFF, value >> 8)
        elif name == 'ldh' and args[1] == 'a':
            self.emit(0xE0, self.high_page(args[0]))
        elif name == 'ldh' and args[0] == 'a':
            self.emit(0xF0, self.high_page(args[1]))
        elif name in ARITHMETIC:  # on a, with a register or a number
            if args[-1] in REGISTERS:
                self.emit(0x80 | ARITHMETIC[name] << 3 | REGISTERS[args[-1]])
            else:
                self.emit(0xC6 | ARITHMETIC[name] << 3, self.number(args[-1]))
        elif name in ('inc', 'dec'):
            self.emit((0x04 if name == 'inc' else 0x05) | REGISTERS[args[0]] << 3)
        elif name == 'swap':  # the two halves of a byte change places
            self.emit(0xCB, 0x30 | REGISTERS[args[0]])
        elif name == 'jr':  # a distance of one byte, counted from the next instruction
            opcode = 0x18 if len(args) == 1 else 0x20 | CONDITIONS[args[0]] << 3
            self.fixups.append((len(self.code) + 1, args[-1]))
            self.emit(opcode, 0)
        else:
            raise ValueError(f'not in this assembler: {line}')

    def link(self):
        for offset, name in self.fixups:
            distance = self.labels[name] - (CODE + offset + 1)
            assert -128 <= distance <= 127, name
            self.code[offset] = distance & 0xFF
        return bytes(self.code)


def program():
    a = Assembler()

    a('di')  # no interrupts: the program waits for what it needs

    # The screen may only be switched off during a vertical blank: wait for one.
    a.label('first_blank')
    a('ldh a,(LINE)')
    a('cp 144')
    a('jr c,first_blank')
    a('xor a')
    a('ldh (DISPLAY_CONTROL),a')  # screen off: video memory can be written at any time
    a('ldh (FRAMES),a')           # the frame counter starts at 0

    # Tile 0, at $8000: eight rows of two bytes, the first the low bit of each
    # pixel's colour and the second its high bit, the leftmost pixel in bit 7.
    # The upper rows are four pixels of colour 1 and four of colour 2, the
    # lower rows the other way round: tile after tile, a checkerboard of
    # 4-pixel squares.
    a('ld hl,TILES')
    for half, low_bits in (('upper', 0xF0), ('lower', 0x0F)):
        a('ld b,4')
        a.label(f'{half}_rows')
        a(f'ld a,${low_bits:02X}')
        a('ld (hl+),a')
        a('cpl')  # the high bits are set where the low ones are not
        a('ld (hl+),a')
        a('dec b')
        a(f'jr nz,{half}_rows')

    # The background map: all its 32 by 32 cells show tile 0. The start-up
    # program leaves its logo's tile numbers there, and so does an emulator
    # that does its work instead.
    a('ld hl,MAP')
    a('xor a')
    a('ld b,4')  # four rounds of 256 cells
    a('ld c,a')
    a.label('fill_map')
    a('ld (hl+),a')
    a('dec c')
    a('jr nz,fill_map')
    a('dec b')
    a('jr nz,fill_map')
    a('ldh (SCROLL_Y),a')  # the screen shows the map from its top left corner
    a('ldh (SCROLL_X),a')

    # Sound. Switched off, the sound circuits set all their registers to
    # zero; switched on, they take writes again.
    a('ldh (SOUND_SWITCH),a')
    a('ld a,$80')
    a('ldh (SOUND_SWITCH),a')
    a('ld a,$77')
    a('ldh (SOUND_VOLUME),a')   # both speakers at full volume
    a('ld a,$22')
    a('ldh (SOUND_OUTPUTS),a')  # channel 2 to both speakers, no other channel
    a('ld a,$80')
    a('ldh (TONE_SHAPE),a')     # half duty
    a('ld a,$F0')
    a('ldh (TONE_VOLUME),a')    # volume 15, held there: no envelope
    a('xor a')
    a('ldh (TONE_PITCH),a')
    a(f'ld a,${0x80 | PITCH_HIGH:02X}')
    a('ldh (TONE_START),a')     # start it, with no length: it plays on

    # Colours 0 and 1 white, 2 and 3 black, as the first frame sets them
    # when no button is held.
    a('ld a,$F0')
    a('ldh (SHADES),a')
    a('ld a,$91')
    a('ldh (DISPLAY_CONTROL),a')  # screen on: the background, tiles from $8000, map from $9800; no window, no sprites

    # Once a frame, at line 144, where the vertical blank starts: first a
    # blank under way ends, then the picture is drawn down to line 144.
    a.label('frame')
    a.label('in_blank')
    a('ldh a,(LINE)')
    a('cp 144')
    a('jr nc,in_blank')
    a.label('drawing')
    a('ldh a,(LINE)')
    a('cp 144')
    a('jr c,drawing')

    # The buttons, in two groups of four. Bit 4 written low chooses the pad,
    # Right Left Up Down in bits 0 to 3; bit 5 written low chooses A B Select
    # Start. A held button reads 0. The reads after the first give the lines
    # time to settle, as the console needs.
    a('ld a,$20')
    a('ldh (BUTTONS),a')
    a('ldh a,(BUTTONS)')
    a('ldh a,(BUTTONS)')
    a('swap a')
    a('and $F0')
    a('ld b,a')
    a('ld a,$10')
    a('ldh (BUTTONS),a')
    for _ in range(4):
        a('ldh a,(BUTTONS)')
    a('and $0F')
    a('or b')
    a('cpl')  # a held button is now 1: Down Up Left Right Start Select B A
    a('ld b,a')
    a('ld a,$30')
    a('ldh (BUTTONS),a')  # neither group chosen

    a('ldh a,(FRAMES)')
    a('inc a')
    a('ldh (FRAMES),a')
    a('ld c,a')

    # The pitch follows both: the frame counter with a bit flipped for each
    # button held. Only the frequency's low byte is written, so the tone is
    # not restarted and goes on unbroken.
    a('xor b')
    a('ldh (TONE_PITCH),a')

    # The colours. Colour 1 steps through the four shades, a step every 16
    # frames; then each button held flips its pattern, read from the table
    # at MIX, whose entry for a set of buttons is at MIX plus that set.
    a(f'ld h,${MIX >> 8:02X}')
    a('ld l,b')        # hl: the table's entry for the buttons held
    a('ld a,c')
    a('rrca')
    a('rrca')
    a('and $0C')       # bits 4 and 5 of the frame counter, moved to where colour 1's shade goes
    a('xor (hl)')
    a('xor $F0')       # over colours 0 and 1 white, 2 and 3 black
    a('ldh (SHADES),a')
    a('jr frame')

    return a.link()


def mix_table():
    """For every set of buttons, the bits of SHADES they flip."""
    table = bytearray(256)
    for held in range(256):
        for bit, (_, pattern) in enumerate(PATTERNS):
            if held >> bit & 1:
                table[held] ^= pattern << 2
    return bytes(table)


def header():
    """The 80 bytes at $100: where the processor starts, then the description
    of the cartridge. The checksum of the whole image is set later."""
    data = bytearray(0x50)
    data[0:4] = bytes([0x00, 0xC3]) + CODE.to_bytes(2, 'little')  # nop, then a jump to the program
    # $104 to $133 hold the logo the start-up program compares; it is not
    # ours, so it stays zero.
    data[0x34:0x44] = b'RL TEST'.ljust(16, b'\0')  # the title; its last byte, 0 at $143, says: not a Game Boy Color program
    # $144 to $14C, all zero: no maker code, no Super Game Boy functions,
    # cartridge type 0 (the program alone, no mapper), size code 0 (32 KiB),
    # no RAM, destination code 0, version 0.
    checksum = 0
    for byte in data[0x34:0x4D]:  # $134 to $14C
        checksum = (checksum - byte - 1) & 0xFF
    data[0x4D] = checksum
    return bytes(data)


def gbx_footer():
    """The 64 bytes after the image that describe the cartridge in the GBX
    format, all numbers big-endian."""
    data = bytearray(0x40)
    data[0x00:0x04] = b'ROM\0'                       # no mapper
    # $04 to $07: no battery, no rumble, no clock, and one unused byte.
    data[0x08:0x0C] = ROM_SIZE.to_bytes(4, 'big')    # the program's size
    data[0x0C:0x10] = (0).to_bytes(4, 'big')         # no RAM
    # $10 to $2F: settings of a mapper, none here.
    data[0x30:0x34] = (0x40).to_bytes(4, 'big')      # the footer's own size
    data[0x34:0x38] = (1).to_bytes(4, 'big')         # the format's version, 1.0
    data[0x38:0x3C] = (0).to_bytes(4, 'big')
    data[0x3C:0x40] = b'GBX!'
    return bytes(data)


def cartridge():
    code = program()
    assert CODE + len(code) <= MIX
    image = bytearray([0xFF]) * ROM_SIZE
    image[ENTRY:CODE] = header()
    image[CODE:CODE + len(code)] = code
    image[MIX:MIX + 256] = mix_table()
    # The checksum of the image: the sum of all its bytes but its own two.
    total = (sum(image) - image[0x14E] - image[0x14F]) & 0xFFFF
    image[0x14E:0x150] = total.to_bytes(2, 'big')
    return bytes(image) + gbx_footer()


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    with open(sys.argv[1], 'wb') as handle:
        handle.write(cartridge())


if __name__ == '__main__':
    main()
