#!/usr/bin/env python3
"""Write a tiny Game Boy Advance test program of our own.

The program fills the screen with a checkerboard, changes its two colours
every frame from a frame counter and from the buttons held, and plays a
square tone on sound channel 2 whose pitch follows the same two values. That
is enough for a frontend test to tell whether picture, sound and input reach
the core and whether two runs with the same input give the same frames.

It is a 1 KiB cartridge image: the 192-byte header, then ARM code assembled
by the few lines below, so the tests need no game of anyone else's. The
header leaves out the logo picture a console compares before it starts a
cartridge, which is someone else's: the image is for emulators, which start
it without that check (mGBA does, with or without a BIOS file).

usage: make_gba_testrom.py <output.gba>

SPDX-License-Identifier: MIT
"""
import sys

ROM_BASE = 0x08000000   # where the cartridge appears to the processor
CODE = 0xC0             # the program starts right after the header
SIZE = 0x400            # the image, padded with 0xFF

# The I/O registers the program uses, as offsets from 0x04000000. The
# hardware's own names are in the comments.
DISPLAY_CONTROL = 0x000      # DISPCNT: video mode, layers shown, picture on or off
LINE = 0x006                 # VCOUNT: the line being drawn, 0 to 227; from 160 on, the vertical blank
BACKGROUND_CONTROL = 0x008   # BG0CNT: where background 0 takes its tiles and its map from
BACKGROUND_SCROLL_X = 0x010  # BG0HOFS
BACKGROUND_SCROLL_Y = 0x012  # BG0VOFS
TONE_SHAPE = 0x068           # SOUND2CNT_L: channel 2's duty, length and volume envelope
TONE_PITCH = 0x06C           # SOUND2CNT_H: channel 2's frequency, length switch and restart
SOUND_OUTPUTS = 0x080        # SOUNDCNT_L: which tone channels reach each speaker, and how loud
SOUND_MIX = 0x082            # SOUNDCNT_H: the tone channels' share of the mix; the sample channels
SOUND_SWITCH = 0x084         # SOUNDCNT_X: all sound on or off
SOUND_BIAS = 0x088           # SOUNDBIAS: the output's middle level and its sample rate
BUTTONS = 0x130              # KEYINPUT: one bit per button, 0 while it is held

LOWEST_PITCH = 0x3C0         # channel 2 plays 131072 / (2048 - pitch) Hz: 120 Hz here


class Register(int):
    """A processor register, told apart from a number written in the instruction."""


# The registers, named for what they hold. The first eight serve every frame;
# the others only the set-up.
IO = Register(0)            # 0x04000000, the start of the I/O registers
FRAME = Register(1)         # the frame counter
HELD = Register(2)          # the buttons held, one bit each: A B Select Start Right Left Up Down R L
VALUE = Register(3)         # a value on its way to memory
PALETTE = Register(4)       # 0x05000000, the background colours
KEYPAD = Register(5)        # 0x04000130, the buttons' register
TEN_BITS = Register(6)      # 0x3FF, ten bits: one for each button
PITCH = Register(7)         # channel 2's pitch for this frame
VIDEO = Register(8)         # 0x06000000, the start of video memory
TOP_ROWS = Register(9)      # a row of the tile's upper half
BOTTOM_ROWS = Register(10)  # a row of the tile's lower half
CURSOR = Register(11)       # where the map is being written
COUNT = Register(12)        # words of the map still to write

CONDITIONS = {'': 0xE, 'NE': 0x1, 'HS': 0x2, 'LO': 0x3}
OPERATIONS = {'AND': 0x0, 'EOR': 0x1, 'SUB': 0x2, 'ADD': 0x4, 'CMP': 0xA, 'ORR': 0xC, 'MOV': 0xD, 'BIC': 0xE, 'MVN': 0xF}
SHIFTS = {'LSL': 0, 'LSR': 1}


def operand_bits(operand):
    """The last operand of a data instruction: a register, a register shifted
    by a fixed amount, or a number that is eight bits rotated right by an even
    amount (bit 25 then says it is a number)."""
    if isinstance(operand, Register):
        return operand
    if isinstance(operand, tuple):
        register, shift, amount = operand
        assert 0 < amount < 32
        return amount << 7 | SHIFTS[shift] << 5 | register
    for rotation in range(0, 32, 2):
        bits = (operand << rotation | operand >> (32 - rotation)) & 0xFFFFFFFF
        if bits < 0x100:
            return 1 << 25 | rotation // 2 << 8 | bits
    raise ValueError(f'{operand:#x} does not fit in one instruction')


class Assembler:
    """Just enough ARM for this file: data instructions, loads and stores, branches."""

    def __init__(self, origin):
        self.origin = origin
        self.words = []
        self.labels = {}
        self.fixups = []  # (index of the branch, label)

    def here(self):
        return self.origin + 4 * len(self.words)

    def label(self, name):
        self.labels[name] = self.here()

    def emit(self, word, condition=''):
        self.words.append(CONDITIONS[condition] << 28 | word)

    def alu(self, mnemonic, *operands):
        """MOV and MVN (two operands), CMP (two), the others (three); a final S sets the flags."""
        name = mnemonic[:3]
        flags = mnemonic.endswith('S') or name == 'CMP'
        if name in ('MOV', 'MVN'):
            (destination, operand), source = operands, 0
        elif name == 'CMP':
            (source, operand), destination = operands, 0
        else:
            destination, source, operand = operands
        self.emit(OPERATIONS[name] << 21 | flags << 20 | source << 16 | destination << 12 | operand_bits(operand))

    def transfer(self, mnemonic, register, base, offset=0, after=False):
        """LDR and STR move a word, LDRH and STRH a halfword, at base + offset.
        With after=True the address is base, and base then moves on by offset."""
        load = mnemonic.startswith('LDR')
        before = 0 if after else 1
        if mnemonic.endswith('H'):
            assert 0 <= offset < 0x100
            self.emit(before << 24 | 1 << 23 | 1 << 22 | load << 20 | base << 16 | register << 12
                      | (offset >> 4) << 8 | 0b1011 << 4 | (offset & 0xF))
        else:
            assert 0 <= offset < 0x1000
            self.emit(1 << 26 | before << 24 | 1 << 23 | load << 20 | base << 16 | register << 12 | offset)

    def branch(self, mnemonic, name):
        self.fixups.append((len(self.words), name))
        self.emit(0b101 << 25, mnemonic[1:])

    def link(self):
        for index, name in self.fixups:
            # The distance counts in words from two instructions past the branch.
            distance = (self.labels[name] - (self.origin + 4 * index + 8)) >> 2
            assert -(1 << 23) <= distance < 1 << 23, name
            self.words[index] |= distance & 0xFFFFFF
        return b''.join(word.to_bytes(4, 'little') for word in self.words)


def program():
    a = Assembler(ROM_BASE + CODE)

    a.alu('MOV', IO, 0x04000000)
    a.alu('MOV', VALUE, 0x80)
    a.transfer('STRH', VALUE, IO, DISPLAY_CONTROL)   # picture off while video memory is written

    # Tile 0: eight rows of eight pixels, four bits each, the leftmost pixel
    # in the lowest bits. The upper rows are four pixels of colour 1 and four
    # of colour 2, the lower rows the other way round: tile after tile, a
    # checkerboard of 4-pixel squares.
    a.alu('MOV', VIDEO, 0x06000000)
    a.alu('MOV', VALUE, 0x11)
    a.alu('ORR', VALUE, VALUE, (VALUE, 'LSL', 8))                   # 0x00001111
    a.alu('ORR', TOP_ROWS, VALUE, (VALUE, 'LSL', 17))               # 0x22221111
    a.alu('MOV', BOTTOM_ROWS, (VALUE, 'LSL', 1))                    # 0x00002222
    a.alu('ORR', BOTTOM_ROWS, BOTTOM_ROWS, (VALUE, 'LSL', 16))      # 0x11112222
    for row in range(8):
        a.transfer('STR', TOP_ROWS if row < 4 else BOTTOM_ROWS, VIDEO, 4 * row)

    # The map, in the last 2 KiB of background memory (0x0600F800): 32 x 32
    # cells of 16 bits, all zero: tile 0, the first 16 colours, not flipped.
    a.alu('ADD', CURSOR, VIDEO, 0xF800)
    a.alu('MOV', VALUE, 0)
    a.alu('MOV', COUNT, 32 * 32 // 2)                               # two cells a word
    a.label('clear')
    a.transfer('STR', VALUE, CURSOR, 4, after=True)
    a.alu('SUBS', COUNT, COUNT, 1)
    a.branch('BNE', 'clear')

    # Colour 0, behind everything, is black; colours 1 and 2 change every frame.
    a.alu('MOV', PALETTE, 0x05000000)
    a.transfer('STRH', VALUE, PALETTE, 0)

    # Background 0 shows that map, 256 x 256 pixels of 16-colour tiles, not scrolled.
    a.transfer('STRH', VALUE, IO, BACKGROUND_SCROLL_X)
    a.transfer('STRH', VALUE, IO, BACKGROUND_SCROLL_Y)
    a.alu('MOV', VALUE, 31 << 8)                                    # map in block 31, tiles in block 0
    a.transfer('STRH', VALUE, IO, BACKGROUND_CONTROL)

    # Sound. The switch goes first: while sound is off, the other sound
    # registers ignore what is written to them.
    a.alu('MOV', VALUE, 0x80)
    a.transfer('STRH', VALUE, IO, SOUND_SWITCH)
    a.alu('MOV', VALUE, 0x200)
    a.transfer('STRH', VALUE, IO, SOUND_BIAS)                       # middle level, 32768 samples a second
    a.alu('MOV', VALUE, 2)
    a.transfer('STRH', VALUE, IO, SOUND_MIX)                        # tone channels at full share, no samples
    a.alu('MOV', VALUE, 0x2200)
    a.alu('ORR', VALUE, VALUE, 0x77)
    a.transfer('STRH', VALUE, IO, SOUND_OUTPUTS)                    # channel 2 to both speakers, both at full volume
    a.alu('MOV', VALUE, 0xF000)
    a.alu('ORR', VALUE, VALUE, 0x80)
    a.transfer('STRH', VALUE, IO, TONE_SHAPE)                       # half duty, volume 15 held, no envelope
    a.alu('MOV', VALUE, 0x8000)
    a.alu('ORR', VALUE, VALUE, LOWEST_PITCH)
    a.transfer('STRH', VALUE, IO, TONE_PITCH)                       # start it, with no length: it plays on

    a.alu('ADD', KEYPAD, IO, BUTTONS)       # a halfword load reaches only 255 bytes past its base
    a.alu('MOV', TEN_BITS, 0x400)
    a.alu('SUB', TEN_BITS, TEN_BITS, 1)
    a.alu('MOV', FRAME, 0)
    a.alu('MOV', VALUE, 0x100)
    a.transfer('STRH', VALUE, IO, DISPLAY_CONTROL)   # mode 0, background 0 shown, picture on

    # Once a frame, at line 160, where the vertical blank starts: first a
    # blank under way ends, then the picture is drawn down to line 160.
    a.label('frame')
    a.transfer('LDRH', VALUE, IO, LINE)
    a.alu('CMP', VALUE, 160)
    a.branch('BHS', 'frame')
    a.label('drawing')
    a.transfer('LDRH', VALUE, IO, LINE)
    a.alu('CMP', VALUE, 160)
    a.branch('BLO', 'drawing')

    a.transfer('LDRH', HELD, KEYPAD, 0)
    a.alu('BIC', HELD, TEN_BITS, HELD)        # now a 1 for each button held
    a.alu('ADD', FRAME, FRAME, 1)

    # Colour 1: the frame counter, with a bit flipped for each button held.
    a.alu('EOR', VALUE, FRAME, HELD)
    a.alu('BIC', VALUE, VALUE, 0x8000)        # colours have 15 bits
    a.transfer('STRH', VALUE, PALETTE, 2)

    # The pitch follows the same value: its low ten bits over the lowest
    # pitch, 120 Hz to 2 kHz. Without the restart bit the tone goes on unbroken.
    a.alu('AND', PITCH, VALUE, TEN_BITS)
    a.alu('ADD', PITCH, PITCH, LOWEST_PITCH)
    a.transfer('STRH', PITCH, IO, TONE_PITCH)

    # Colour 2: white, with a bit taken away for each button held.
    a.alu('MVN', VALUE, HELD)
    a.alu('BIC', VALUE, VALUE, 0x8000)
    a.transfer('STRH', VALUE, PALETTE, 4)
    a.branch('B', 'frame')

    return a.link()


def header():
    """The 192 bytes every cartridge starts with."""
    data = bytearray(CODE)
    # The processor starts here: a branch to the program, past the header.
    data[0:4] = (0xEA000000 | (CODE - 8) >> 2).to_bytes(4, 'little')
    # 0x004 to 0x09F hold the logo a console compares; it is not ours, so it stays zero.
    data[0xA0:0xAC] = b'RL TEST'.ljust(12, b'\0')    # title
    data[0xAC:0xB0] = b'ZRLE'                        # game code
    data[0xB0:0xB2] = b'00'                          # maker code: none
    data[0xB2] = 0x96                                # fixed value
    # 0xB3: the console, 0xB4: device type, 0xB5 to 0xBB: reserved, 0xBC:
    # version, all zero. 0xBD makes the bytes 0xA0 to 0xBD add up to -0x19.
    data[0xBD] = -(sum(data[0xA0:0xBD]) + 0x19) & 0xFF
    return bytes(data)


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    code = program()
    assert CODE + len(code) <= SIZE
    image = bytearray([0xFF]) * SIZE
    image[:CODE] = header()
    image[CODE:CODE + len(code)] = code
    with open(sys.argv[1], 'wb') as handle:
        handle.write(image)


if __name__ == '__main__':
    main()
