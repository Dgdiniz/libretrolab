#!/usr/bin/env python3
"""Write a tiny Atari 7800 test program of our own.

The program fills the picture with a checkerboard drawn by MARIA, changes its
two colours every frame from a frame counter and from the inputs held on both
joysticks and the console's switches, and plays a square tone whose pitch
follows the same values. That is enough for a frontend test to tell whether
picture, sound and input reach the core and whether two runs with the same
input give the same frames.

MARIA draws each line from a display list list: a list of zones, each a
number of lines and the address of a display list, which names the objects
drawn across those lines. Here every zone is 8 lines and the zones take one
of two display lists in turn. Each list draws the same row of 20 bytes twice,
side by side, in the 160A mode (four pixels of two bits a byte): 4 pixels of
colour 1, then 4 pixels left out, and so on across the 160 pixels of a line.
The second list starts 4 pixels further right, so the zones together make a
checkerboard. The squares take palette 0's colour 1 and the pixels left out
take the background's. MARIA reads each line of a zone a page higher than
the line below it, so the row is in 8 pages, one for each line.

A frame of the core is 262 lines. The core sets the inputs as a frame
starts, at line 1; MARIA's display starts at line 16, where the vertical
blank bit of its status register goes to 0; the first line the frontend is
given is line 26. The program waits for that bit to fall and reads the
inputs then, and it writes the two colours and the tone's divider in line
17. So an input held changes the frame in which it is held: the whole
picture, and the tone as soon as the count its channel is running ends. The
program then waits for the next vertical blank (line 258) and for the next
display.

BUTTONS is three bytes, 1 for each input held: the joysticks in the first
(player 1's Right, Left, Down and Up in bits 7 to 4, player 2's in bits 3 to
0); the console's switches in the second (Reset in bit 0, Select in bit 1,
Pause in bit 3, the left difficulty in bit 6 and the right one in bit 7); the
fire buttons in the third (player 1's button 2 and button 1 in bits 7 and 6,
player 2's in bits 5 and 4). The program puts both joysticks in two-button
mode, so each of their buttons is read apart. The core holds the joysticks
with Up, Down, Left, Right, B (button 1) and A (button 2) of each RetroPad,
and the switches with X (Reset), Select, Start (Pause), L and R (the
difficulties) of the first.

The colours and the tone take BUTTONS folded into one byte by exclusive or.
The squares follow the frame counter with a bit flipped for each input held,
the background follows the inputs held, inverted. The squares take a
brightness from the lower half of the sixteen and the background one from
the upper half, so the two never take the same colour, and every input held
alone changes at least one of them. The tone is channel 0 of the TIA, a pure
tone, its divider written every frame and never restarted. The program also
adds up the inputs of every frame, so that a frame run with other inputs
leaves a difference in the machine's state that lasts: that is what a
rollback test compares.

Reset, Select and Pause are switches the program reads like any other input:
it never starts over or stops on them.

It is a 16 KiB cartridge image with no bank switching, mapped at $C000-$FFFF,
after the 128-byte A78 header that says so: a plain cartridge with no sound
chip of its own, a joystick on each port, NTSC. The header lets the core
read the cartridge's kind from the image instead of keeping what the game
loaded before it left. The image carries no signature, which a console's
BIOS checks before it starts a cartridge in 7800 mode; the core starts the
cartridge itself when it is given no BIOS. It is assembled by the few lines
below, so the tests need no game of anyone else's.

usage: make_a78_testrom.py <output.a78>

SPDX-License-Identifier: MIT
"""
import sys

ROM_START = 0xC000      # a plain cartridge fills the top of the address space
ROM_SIZE = 0x4000       # 16 KiB: $C000-$FFFF
GRAPHICS = 0xC000       # the squares' row, at the start of 8 pages: $C000, $C100 ... $C700
LISTS = 0xF000          # the two display lists, then the display list list
CODE = 0xF100           # the program

# The addresses the program reads and writes, by name. The hardware's own
# names are in the comments. Addresses below $100 are reached in one byte
# (the zero page), so the TIA's and MARIA's registers and the RAM all are.
NAMES = {
    # The console's own latch, written once.
    'CONSOLE': 0x01,            # INPTCTRL: bit 0 locks the console in 7800 mode, bit 1 turns MARIA on, bit 2 puts the BIOS out of the way
    # The TIA, read: in two-button mode, bit 7 is 1 while a button is held.
    'FIRE_BUTTONS': 0x08,       # INPT0 to INPT3: player 1's button 2 and button 1, then player 2's
    # The TIA, written: its sound.
    'TONE_SHAPE': 0x15,         # AUDC0: channel 0's waveform
    'TONE_PITCH': 0x17,         # AUDF0: channel 0's divider, less one: five bits
    'TONE_VOLUME': 0x19,        # AUDV0: channel 0's volume, four bits
    'OTHER_VOLUME': 0x1A,       # AUDV1: channel 1's volume
    # MARIA.
    'BACKGROUND': 0x20,         # BACKGRND: the colour of a pixel no object draws
    'SQUARE_COLOUR': 0x21,      # P0C1: palette 0's colour 1, which the squares take
    'STATUS': 0x28,             # MSTAT: bit 7 is 1 during the vertical blank
    'LIST_HIGH': 0x2C,          # DPPH: the display list list's address, high byte
    'LIST_LOW': 0x30,           # DPPL: its low byte
    'RESERVED': 0x38,           # OFFSET: kept for a later console, to be left at 0
    'CONTROL': 0x3C,            # CTRL: the colour kill, the DMA, the character width, the border, transparency, the read mode
    # The chip with the timer and the ports (the RIOT, a 6532).
    'JOYSTICKS': 0x0280,        # SWCHA: player 1's Right Left Down Up in bits 7 to 4, player 2's in bits 3 to 0, 0 while held
    'SWITCHES': 0x0282,         # SWCHB: read, the console's switches, 0 while held; written, the level of each bit the RIOT drives
    'SWITCH_DRIVEN': 0x0283,    # CTLSWB: 1 for each bit of SWITCHES the RIOT drives
    # The RAM: the zero page's $40-$FF.
    'FRAMES': 0x40,             # the frame counter
    'BUTTONS': 0x41,            # three bytes, 1 for each input held: see above
    'TOTAL': 0x44,              # three bytes: BUTTONS added up over every frame
    'FOLDED': 0x47,             # BUTTONS' three bytes folded into one
    'MIXED': 0x48,              # FRAMES ^ FOLDED
    'PITCH': 0x49,              # the divider written to TONE_PITCH this frame
}
RAM_BYTES = 10              # FRAMES to PITCH

ZONE_LINES = 8              # lines in a zone of the checkerboard
ZONES = 32                  # 256 lines: more than MARIA reads in a frame (242 in the core)
ROW = bytes([0x55, 0x00] * 10)   # 4 pixels of colour 1, then 4 left out, ten times: 80 pixels
TWO_BUTTONS = 0x14          # for SWITCH_DRIVEN: bits 2 and 4 driven, at 0, put the joysticks in two-button mode
DMA_OFF = 0x60              # for CONTROL: MARIA reads nothing
DMA_ON = 0x40               # for CONTROL: MARIA reads the display lists; 160A, colour, transparent pixels, the background's border
PURE_TONE = 0x0C            # for TONE_SHAPE: a pure tone, the audio clock divided by 6 and then by the divider
HALF_VOLUME = 0x08          # for TONE_VOLUME: half the loudest


class Assembler:
    """Just enough 6502 for this file, one instruction a line written the
    usual way: '#' for a number, an address or a name for a memory operand
    (in one byte when it is below $100), ',x' to add X, 'a' for the
    accumulator, and a label for a jump or a branch. A name may be followed
    by '+1' for the byte after it."""

    # The opcode for each mnemonic and kind of operand.
    OPCODES = {
        'lda': {'#': 0xA9, 'zp': 0xA5, 'abs': 0xAD, 'zp,x': 0xB5},
        'ldx': {'#': 0xA2},
        'sta': {'zp': 0x85, 'abs': 0x8D, 'zp,x': 0x95},
        'and': {'#': 0x29},
        'ora': {'#': 0x09},
        'eor': {'#': 0x49, 'zp': 0x45},
        'adc': {'zp': 0x65},
        'inc': {'zp': 0xE6},
        'ror': {'zp': 0x66},
        'bit': {'zp': 0x24},
        'asl': {'a': 0x0A},
        'lsr': {'a': 0x4A},
        'jmp': {'abs': 0x4C},
    }
    IMPLIED = {'sei': 0x78, 'cld': 0xD8, 'clc': 0x18, 'txs': 0x9A, 'dex': 0xCA, 'rti': 0x40}
    BRANCHES = {'bpl': 0x10, 'bmi': 0x30}

    def __init__(self, origin):
        self.origin = origin
        self.code = bytearray()
        self.labels = {}
        self.fixups = []  # (offset, label, kind)

    def here(self):
        return self.origin + len(self.code)

    def label(self, name):
        assert name not in self.labels, name
        self.labels[name] = self.here()

    def emit(self, *values):
        self.code.extend(values)

    @staticmethod
    def number(text):
        """A number written '$1F' or '31', or a name, maybe with '+n' after it."""
        name, _, plus = text.partition('+')
        if name in NAMES:
            return NAMES[name] + (int(plus) if plus else 0)
        return int(text[1:], 16) if text.startswith('$') else int(text)

    def __call__(self, line):
        """Assembles one instruction, such as 'sta BACKGROUND' or 'bpl clear'."""
        mnemonic, _, operand = line.partition(' ')
        operand = operand.strip()
        if mnemonic in self.IMPLIED:
            assert not operand, line
            self.emit(self.IMPLIED[mnemonic])
            return
        if mnemonic in self.BRANCHES:
            self.emit(self.BRANCHES[mnemonic])
            self.fixups.append((len(self.code), operand, 'branch'))
            self.emit(0)
            return
        if operand == 'a':
            self.emit(self.OPCODES[mnemonic]['a'])
            return
        if operand.startswith('#'):
            value = self.number(operand[1:])
            assert 0 <= value < 0x100, line
            self.emit(self.OPCODES[mnemonic]['#'], value)
            return
        indexed = operand.endswith(',x')
        text = operand[:-2] if indexed else operand
        name = text.partition('+')[0]
        if not text.startswith('$') and name not in NAMES and not text[0].isdigit():
            # A label: the only absolute operand that is not a name.
            self.emit(self.OPCODES[mnemonic]['abs'])
            self.fixups.append((len(self.code), text, 'word'))
            self.emit(0, 0)
            return
        address = self.number(text)
        mode = 'zp' if address < 0x100 else 'abs'
        if indexed:
            mode += ',x'
        self.emit(self.OPCODES[mnemonic][mode])
        self.emit(address & 0xFF)
        if mode.startswith('abs'):
            self.emit(address >> 8)

    def link(self):
        for offset, name, kind in self.fixups:
            target = self.labels[name]
            if kind == 'word':
                self.code[offset] = target & 0xFF
                self.code[offset + 1] = target >> 8
            else:
                # A branch counts from the end of its instruction.
                distance = target - (self.origin + offset + 1)
                assert -128 <= distance <= 127, name
                self.code[offset] = distance & 0xFF
        return bytes(self.code)


def display_list(first_pixel):
    """Two objects, the row's 20 bytes each, side by side from `first_pixel`,
    in palette 0. A part past the line's 160 pixels is not drawn."""
    out = bytearray()
    for pixel in (first_pixel, first_pixel + 4 * len(ROW)):
        # The four-byte header: the graphics' address, low byte; the palette
        # in bits 7 to 5 and the width as 32 less the bytes in bits 4 to 0;
        # the address's high byte; the horizontal position.
        out += bytes([GRAPHICS & 0xFF, (0 << 5) | (32 - len(ROW)), GRAPHICS >> 8, pixel])
    # A header whose second byte is 0 ends the list.
    out += bytes([0x00, 0x00])
    return bytes(out)


def display_lists():
    """The two display lists and the display list list, as they lie from LISTS."""
    even = display_list(0)
    odd = display_list(4)       # the squares a square further right
    lists = even + odd
    first = LISTS + len(lists)
    for zone in range(ZONES):
        target = LISTS if zone % 2 == 0 else LISTS + len(even)
        # A zone: its lines less one in bits 3 to 0 (no interrupt, no holes
        # in the graphics), then its display list's address, high byte first.
        lists += bytes([ZONE_LINES - 1, target >> 8, target & 0xFF])
    return lists, first


def program(list_list):
    a = Assembler(CODE)

    a.label('reset')
    a('sei')                    # no interrupt is wanted: MARIA sends one only when a zone asks for it
    a('cld')                    # binary arithmetic
    a('lda #$07')
    a('sta CONSOLE')            # locked in 7800 mode, with MARIA on and the BIOS out of the way: a console needs it, the core takes no notice
    a(f'lda #${DMA_OFF:02X}')
    a('sta CONTROL')            # MARIA reads nothing until the display list list is in place
    a('ldx #$FF')
    a('txs')                    # the stack at $01FF; only an interrupt would use it
    a('lda #$00')
    a('sta RESERVED')
    # The program's RAM to zero.
    a(f'ldx #{RAM_BYTES - 1}')
    a.label('clear')
    a('sta FRAMES,x')
    a('dex')
    a('bpl clear')
    # Both joysticks in two-button mode: bits 2 and 4 of SWITCHES driven by
    # the RIOT, at 0. A is still 0.
    a('sta SWITCHES')
    a(f'lda #${TWO_BUTTONS:02X}')
    a('sta SWITCH_DRIVEN')
    # The tone plays from now on; its divider is set every frame.
    a(f'lda #${PURE_TONE:02X}')
    a('sta TONE_SHAPE')
    a(f'lda #${HALF_VOLUME:02X}')
    a('sta TONE_VOLUME')
    a('lda #$00')
    a('sta OTHER_VOLUME')
    a(f'lda #${list_list >> 8:02X}')
    a('sta LIST_HIGH')
    a(f'lda #${list_list & 0xFF:02X}')
    a('sta LIST_LOW')
    # MARIA's reading is turned on in a vertical blank, so that it starts
    # with the display list list's first zone at the top of a frame.
    a.label('first_blank')
    a('bit STATUS')
    a('bpl first_blank')
    a(f'lda #${DMA_ON:02X}')
    a('sta CONTROL')

    # Once per frame, from the vertical blank: wait for the display to
    # start (line 16 of the core's frame). The core set this frame's inputs
    # at its line 1, so the inputs read below are the ones for this frame,
    # and the colours and the tone are set before line 26, the first one
    # the frontend is given.
    a.label('frame')
    a('bit STATUS')
    a('bmi frame')

    # BUTTONS: the joysticks, then the switches, 1 for each held.
    a('lda JOYSTICKS')
    a('eor #$FF')
    a('sta BUTTONS')
    a('lda SWITCHES')
    a('eor #$FF')
    a('and #$CB')               # Reset, Select, Pause and the two difficulties; bits 2 and 4 are the button modes, bit 5 none
    a('sta BUTTONS+1')
    # The fire buttons: bit 7 of each, from player 2's button 1 to player 1's
    # button 2, each into the carry and then into bit 7 of BUTTONS+2 as the
    # ones before it move down a place.
    a('lda #$00')
    a('sta BUTTONS+2')
    a('ldx #3')
    a.label('fire')
    a('lda FIRE_BUTTONS,x')
    a('asl a')
    a('ror BUTTONS+2')
    a('dex')
    a('bpl fire')

    # The running total of the inputs, three bytes: a frame run with other
    # inputs changes it for good.
    a('clc')
    for offset in range(3):
        a(f'lda TOTAL+{offset}')
        a(f'adc BUTTONS+{offset}')
        a(f'sta TOTAL+{offset}')

    a('inc FRAMES')

    # The colours. A colour is a hue in its top four bits and a brightness
    # in the bottom four. The background keeps bit 3 set and the squares
    # keep it clear, so the squares take a brightness from the lower half
    # and the background one from the upper half: they never take the same
    # colour. A square's colour is made a place higher, which shows the
    # frame counter's lowest bit, so it changes every frame; then every bit
    # of FOLDED is in one colour or the other, bit 3 in the squares' and
    # bits 2 and 7 in the background's.
    a('lda BUTTONS')
    a('eor BUTTONS+1')
    a('eor BUTTONS+2')
    a('sta FOLDED')
    a('eor #$FF')
    a('ora #$08')
    a('sta BACKGROUND')         # the pixels between the squares: the inputs held, inverted
    a('lda FRAMES')
    a('eor FOLDED')
    a('sta MIXED')
    a('asl a')
    a('and #$F7')
    a('sta SQUARE_COLOUR')      # the squares: the frame counter, a bit flipped for each input held

    # The tone's divider: the same value, its eight bits folded to the five
    # the divider takes (the top three onto the bottom three). Only the
    # divider is written, so the tone goes on unbroken.
    a('lda MIXED')
    for _ in range(5):
        a('lsr a')
    a('eor MIXED')
    a('and #$1F')
    a('sta PITCH')
    a('sta TONE_PITCH')

    # The display, until the vertical blank starts (line 258); then the
    # next frame.
    a.label('display')
    a('bit STATUS')
    a('bpl display')
    a('jmp frame')

    # MARIA's interrupt, and an IRQ or a BRK: none comes, and one that did
    # would go back to where it came from.
    a.label('interrupt')
    a('rti')

    return a.link(), a.labels


def header(size):
    """The A78 header: which cartridge the image holds, for the emulator."""
    out = bytearray(128)
    out[0] = 1                              # the header's version
    out[1:10] = b'ATARI7800'                # the mark an emulator looks for
    title = b'libretrolab test program'
    out[17:17 + len(title)] = title         # the title: 32 bytes from byte 17
    out[49:53] = size.to_bytes(4, 'big')    # the cartridge's bytes, after the header
    out[53:55] = bytes([0x00, 0x00])        # its kind: no bank switching, no sound chip, no RAM of its own
    out[55] = 1                             # a 7800 joystick on port 1
    out[56] = 1                             # and on port 2
    out[57] = 0                             # NTSC
    out[100:128] = b'ACTUAL CART DATA STARTS HERE'
    return bytes(out)


def cartridge():
    rom = bytearray([0xFF]) * ROM_SIZE
    # The row of squares, at the start of each of the pages MARIA reads for
    # the lines of a zone: the zone's last line from GRAPHICS' page, each
    # line above it from the next page up.
    for line in range(ZONE_LINES):
        at = GRAPHICS - ROM_START + line * 0x100
        rom[at:at + len(ROW)] = ROW
    lists, list_list = display_lists()
    assert LISTS + len(lists) <= CODE
    rom[LISTS - ROM_START:LISTS - ROM_START + len(lists)] = lists
    code, labels = program(list_list)
    assert CODE + len(code) <= 0x10000 - 6
    rom[CODE - ROM_START:CODE - ROM_START + len(code)] = code
    # The vectors at the end: MARIA's interrupt (NMI), reset, and IRQ or BRK.
    for offset, name in ((0x3FFA, 'interrupt'), (0x3FFC, 'reset'), (0x3FFE, 'interrupt')):
        rom[offset:offset + 2] = labels[name].to_bytes(2, 'little')
    return header(len(rom)) + bytes(rom)


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    with open(sys.argv[1], 'wb') as handle:
        handle.write(cartridge())


if __name__ == '__main__':
    main()
