#!/usr/bin/env python3
"""Write a tiny Atari 2600 test program of our own.

The program fills the picture with a checkerboard, changes its colours every
frame from a frame counter and from the inputs held on the left joystick and
the console's switches, and plays a square tone whose pitch follows the same
two values. That is enough for a frontend test to tell whether picture, sound
and input reach the core and whether two runs with the same input give the
same frames.

This console keeps no picture: the program draws each line as the beam
runs, so it times the whole frame itself. A frame is 262 lines (NTSC): 3 of
vertical sync, 37 of vertical blank, 192 of picture and 30 of overscan. The
program counts the lines by halting the processor until each one ends
(WSYNC), and times the vertical blank with the console's timer. It reads the
inputs in the vertical blank, before the picture, so an input held changes
the frame in which it is held.

The checkerboard is the playfield, in score mode: its squares take player
0's colour on the left half of the picture and player 1's on the right half,
and the squares between them take the background's. The left squares follow
the frame counter with a bit flipped for each button held, the background
follows the buttons held, inverted, and the right squares follow the frame
counter with a bit flipped for each switch moved from where it starts. The
squares take one of the four lower brightness levels and the background one
of the four upper ones, so the pattern never fades into one colour. The tone
is channel 0 of the TIA, a pure tone, its divider written every frame and
never restarted. The program also adds up the inputs of every frame, so
that a frame run with other inputs leaves a difference in the machine's
state that lasts: that is what a rollback test compares.

The console's Reset switch is an input like the others here: the program
reports it and never starts over on it.

It is a 4 KiB cartridge image with no bank switching, assembled by the few
lines below, so the tests need no game of anyone else's. It takes no
interrupt (the 6507 has no interrupt line) and draws no sprite.

usage: make_a26_testrom.py <output.a26>

SPDX-License-Identifier: MIT
"""
import sys

ROM_SIZE = 0x1000   # 4 KiB: the cartridge fills the processor's $1000-$1FFF
ORIGIN = 0xF000     # where the image's first byte is, as the program writes addresses

# The addresses the program reads and writes, by name. The hardware's own
# names are in the comments. Addresses below $100 are reached in one byte
# (the zero page), so the TIA's registers and the RAM all are.
NAMES = {
    # The video and sound chip (the TIA), written.
    'SYNC': 0x00,               # VSYNC: bit 1 set starts the vertical sync, cleared ends it
    'BLANK': 0x01,              # VBLANK: bit 1 blanks the picture; bits 6 and 7 (latch the buttons, ground the paddles) stay 0
    'WAIT_LINE': 0x02,          # WSYNC: a write halts the processor until the line ends
    'LEFT_COLOUR': 0x06,        # COLUP0: player 0's colour, which the playfield takes on the left half in score mode
    'RIGHT_COLOUR': 0x07,       # COLUP1: player 1's, which it takes on the right half
    'BACKGROUND': 0x09,         # COLUBK
    'PLAYFIELD_CONTROL': 0x0A,  # CTRLPF: bit 1 the score mode, bit 0 a mirrored right half
    'PLAYFIELD0': 0x0D,         # PF0: the first 4 cells of each half, from bit 4 to bit 7
    'PLAYFIELD1': 0x0E,         # PF1: the next 8 cells, from bit 7 to bit 0
    'PLAYFIELD2': 0x0F,         # PF2: the last 8 cells, from bit 0 to bit 7
    'TONE_SHAPE': 0x15,         # AUDC0: channel 0's waveform
    'TONE_PITCH': 0x17,         # AUDF0: channel 0's divider, less one: five bits
    'TONE_VOLUME': 0x19,        # AUDV0: channel 0's volume, four bits
    # The TIA, read.
    'FIRE': 0x0C,               # INPT4: bit 7 is the left joystick's button, 0 while held
    # The chip with the RAM, the timer and the ports (the RIOT, a 6532).
    'JOYSTICKS': 0x0280,        # SWCHA: the left joystick's Right Left Down Up in bits 7 to 4, the right one's in bits 3 to 0, 0 while held
    'SWITCHES': 0x0282,         # SWCHB: Reset in bit 0 and Select in bit 1, 0 while held; 1 in bit 3 at colour, 0 at black and white; the left and right difficulty in bits 6 and 7, 1 at A
    'TIMER': 0x0284,            # INTIM: the timer's count
    'TIMER_64': 0x0296,         # TIM64T: a write starts the timer from that count, one step down every 64 cycles
    # The RAM, $80 to $FF.
    'FRAMES': 0x80,             # the frame counter
    'BUTTONS': 0x81,            # the inputs, a word, 1 while held or moved: see below
    'PITCH': 0x83,              # the divider written to TONE_PITCH this frame
    'TOTAL': 0x84,              # a word: BUTTONS added up over every frame
    'PATTERN': 0x86,            # three bytes: the playfield of the next row, for PF0, PF1 and PF2
}

# BUTTONS, from bit 0: Reset, Select, none, the button, Up, Down, Left and
# Right in its low byte; black and white in bit 11, the left difficulty at A
# in bit 14 and the right one at A in bit 15. A switch counts as moved when
# it is away from where the console starts it: at colour, both difficulties
# at B.

ROWS = 24                   # the picture's rows of squares
ROW_LINES = 8               # lines in a row: 24 x 8 = 192 lines of picture
OVERSCAN_LINES = 30
# The timer starts 11 cycles into the first line of the vertical blank and
# reads 0 from 44 x 64 - 63 cycles on: in its 37th line, which then ends.
BLANK_TIMER = 44
PURE_TONE = 0x0C            # for TONE_SHAPE: a pure tone, the audio clock divided by 6 and then by the divider
HALF_VOLUME = 0x08          # for TONE_VOLUME: half the loudest
# The first row of the checkerboard: cells off, on, off, on... from the
# left, the right half the same; each row below swaps them.
FIRST_ROW = (0xA0, 0x55, 0xAA)


class Assembler:
    """Just enough 6502 for this file, one instruction a line written the
    usual way: '#' for a number, an address or a name for a memory operand
    (in one byte when it is below $100), ',x' to add X, 'a' for the
    accumulator, and a label for a jump or a branch. A name may be followed
    by '+1' for the byte after it."""

    # The opcode for each mnemonic and kind of operand.
    OPCODES = {
        'lda': {'#': 0xA9, 'zp': 0xA5, 'abs': 0xAD},
        'ldx': {'#': 0xA2},
        'ldy': {'#': 0xA0},
        'sta': {'zp': 0x85, 'abs': 0x8D, 'zp,x': 0x95},
        'and': {'#': 0x29},
        'ora': {'#': 0x09, 'zp': 0x05},
        'eor': {'#': 0x49, 'zp': 0x45},
        'adc': {'zp': 0x65},
        'inc': {'zp': 0xE6},
        'asl': {'a': 0x0A},
        'lsr': {'a': 0x4A},
        'jmp': {'abs': 0x4C},
    }
    IMPLIED = {
        'sei': 0x78, 'cld': 0xD8, 'clc': 0x18, 'txs': 0x9A, 'txa': 0x8A,
        'inx': 0xE8, 'dex': 0xCA, 'dey': 0x88,
    }
    BRANCHES = {'bne': 0xD0}

    def __init__(self):
        self.code = bytearray()
        self.labels = {}
        self.fixups = []  # (offset, label, kind)

    def here(self):
        return ORIGIN + len(self.code)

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
        """Assembles one instruction, such as 'sta WAIT_LINE' or 'bne lines'."""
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
                distance = target - (ORIGIN + offset + 1)
                assert -128 <= distance <= 127, name
                self.code[offset] = distance & 0xFF
        return bytes(self.code)


def program():
    a = Assembler()

    a.label('reset')
    a('sei')                    # as any 6502 program starts, though no interrupt can come
    a('cld')                    # binary arithmetic
    # Every register of the TIA, and the 128 bytes of RAM, to zero: the zero
    # page's addresses $00-$7F reach the TIA (each register twice), $80-$FF
    # the RAM. A write to WAIT_LINE among them only costs the rest of a line.
    a('ldx #0')
    a('txa')
    a.label('clear')
    a('sta $00,x')
    a('inx')
    a('bne clear')
    a('dex')
    a('txs')                    # the stack at $FF; the program never uses it
    a('lda #$02')
    a('sta BLANK')              # the picture blank until the first frame draws it
    a('sta PLAYFIELD_CONTROL')  # score mode; the right half repeats the left
    a(f'lda #${PURE_TONE:02X}')
    a('sta TONE_SHAPE')
    a(f'lda #${HALF_VOLUME:02X}')
    a('sta TONE_VOLUME')        # the tone plays from now on; its divider is set every frame

    # Once per frame, from the first line of the vertical sync. The picture
    # is blank here, from the overscan on.
    a.label('frame')
    a('lda #$02')
    a('sta SYNC')               # the vertical sync, for three lines
    a('sta WAIT_LINE')
    a('sta WAIT_LINE')
    a('sta WAIT_LINE')
    a('lda #$00')
    a('sta SYNC')               # the sync ends and the frame begins
    # An emulator hands a frame to the frontend at the end of the vertical
    # sync (Stella stops the processor at that write), and reads the input
    # for the next one just before it goes on: the inputs read below are
    # the ones for this frame.

    # The vertical blank: 37 lines, timed by the timer, in which the inputs
    # are read and the colours and the tone set.
    a(f'lda #{BLANK_TIMER}')
    a('sta TIMER_64')

    # BUTTONS' low byte: Reset, Select, the button and the four directions,
    # where nothing is held: 0 for each held, then all turned over.
    a('lda JOYSTICKS')
    a('and #$F0')               # Right Left Down Up of the left joystick, in bits 7 to 4
    a('sta BUTTONS')
    a('lda FIRE')
    a('and #$80')               # the button
    for _ in range(4):
        a('lsr a')              # to bit 3
    a('ora BUTTONS')
    a('sta BUTTONS')
    a('lda SWITCHES')
    a('and #$03')               # Select and Reset, in bits 1 and 0
    a('ora BUTTONS')
    a('eor #$FB')               # 1 for each input held; bit 2, which has none, stays 0
    a('sta BUTTONS')
    # The high byte: the three switches the console keeps where they were
    # put, at the bits SWITCHES has them, 1 when moved from where they start.
    a('lda SWITCHES')
    a('eor #$08')               # the colour switch starts at colour, which reads 1
    a('and #$C8')               # both difficulties (start at B, which reads 0) and the colour switch
    a('sta BUTTONS+1')

    # The running total of the inputs, a word: a frame run with other
    # inputs changes it for good.
    a('clc')
    a('lda TOTAL')
    a('adc BUTTONS')
    a('sta TOTAL')
    a('lda TOTAL+1')
    a('adc BUTTONS+1')
    a('sta TOTAL+1')

    a('inc FRAMES')

    # The colours. The TIA reads seven bits of a colour, bits 7 to 1: the
    # hue in the top four, the brightness in the next three. The squares
    # keep bit 3 clear and the background keeps it set, so the squares take
    # one of the four lower brightness levels and the background one of the
    # four upper ones: they never take the same colour. A square's colour is
    # made a place higher, which shows the frame counter's lowest bit, so it
    # changes every frame.
    a('lda FRAMES')
    a('eor BUTTONS')
    a('asl a')
    a('and #$F7')
    a('sta LEFT_COLOUR')        # the left squares: the frame counter, a bit flipped for each button held
    a('lda BUTTONS')
    a('eor #$FF')
    a('ora #$08')
    a('sta BACKGROUND')         # the squares between: the buttons held, inverted
    a('lda BUTTONS+1')
    a('lsr a')
    a('lsr a')                  # the switches' bits 7, 6 and 3 to 5, 4 and 1, which reach the colour
    a('eor FRAMES')
    a('asl a')
    a('and #$F7')
    a('sta RIGHT_COLOUR')       # the right squares: the frame counter, a bit flipped for each switch moved

    # The tone's divider: the frame counter with a bit flipped for each
    # input, the eight bits folded to the five the divider takes (the top
    # three onto the bottom three). Only the divider is written, so the tone
    # goes on unbroken, and it is written at the start of the frame, so the
    # frame's sound has it.
    a('lda FRAMES')
    a('eor BUTTONS')
    a('eor BUTTONS+1')
    a('sta PITCH')
    for _ in range(5):
        a('lsr a')
    a('eor PITCH')
    a('and #$1F')
    a('sta PITCH')
    a('sta TONE_PITCH')

    # The first row's pattern; each row swaps it for the next.
    for offset, value in enumerate(FIRST_ROW):
        a(f'lda #${value:02X}')
        a(f'sta PATTERN+{offset}')
    a(f'ldx #{ROWS}')

    # The timer reads 0 in the last line of the blank; that line then ends.
    a.label('in_blank')
    a('lda TIMER')
    a('bne in_blank')
    a('sta WAIT_LINE')
    a('sta BLANK')              # A is 0: the picture shows from this line

    # The picture: each row's pattern is written in the first cycles of its
    # first line, before the beam reaches the cells it sets (PF0's at the
    # 23rd cycle of a line, PF1's at the 28th, PF2's at the 39th), and the
    # next row's is made from it.
    a.label('row')
    for offset in range(3):
        a(f'lda PATTERN+{offset}')
        a(f'sta PLAYFIELD{offset}')
    for offset, flip in enumerate((0xF0, 0xFF, 0xFF)):
        a(f'lda PATTERN+{offset}')
        a(f'eor #${flip:02X}')
        a(f'sta PATTERN+{offset}')
    a(f'ldy #{ROW_LINES}')
    a.label('lines')
    a('sta WAIT_LINE')
    a('dey')
    a('bne lines')
    a('dex')
    a('bne row')

    # The overscan: blank lines, then the next frame.
    a('lda #$02')
    a('sta BLANK')
    a(f'ldx #{OVERSCAN_LINES}')
    a.label('overscan')
    a('sta WAIT_LINE')
    a('dex')
    a('bne overscan')
    a('jmp frame')

    return a.link(), a.labels


def cartridge():
    code, labels = program()
    assert len(code) <= ROM_SIZE - 6
    image = bytearray([0xFF]) * ROM_SIZE
    image[:len(code)] = code
    # The vectors at the end: NMI, reset, IRQ and BRK. The 6507 has no
    # interrupt line, and a BRK, which the program has none of, would start
    # it over.
    for offset in (0xFFA, 0xFFC, 0xFFE):
        image[offset:offset + 2] = labels['reset'].to_bytes(2, 'little')
    # An emulator takes a 4 KiB image whose halves are the same for a 2 KiB
    # cartridge.
    assert image[:0x800] != image[0x800:]
    return bytes(image)


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    with open(sys.argv[1], 'wb') as handle:
        handle.write(cartridge())


if __name__ == '__main__':
    main()
