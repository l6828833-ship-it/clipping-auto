"""Which shots AI reframing shows whole on a blurred backdrop."""

import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location("auto_frame", Path(__file__).parents[1] / "scripts/auto_frame.py")
frame = importlib.util.module_from_spec(spec)
spec.loader.exec_module(frame)


class WholeFrame(unittest.TestCase):
    def test_a_long_shot_with_nobody_in_it_is_shown_whole(self):
        self.assertTrue(frame.shows_whole(1.0, 6.0, coverage=0.6, after_fit=False))

    def test_a_short_cutaway_between_people_keeps_the_crop(self):
        self.assertFalse(frame.shows_whole(1.0, 1.0, coverage=0.6, after_fit=False))

    def test_a_short_shot_continues_a_stretch_already_shown_whole(self):
        self.assertTrue(frame.shows_whole(1.0, 1.0, coverage=0.6, after_fit=True))

    def test_a_clip_with_nobody_in_it_is_shown_whole_however_fast_it_cuts(self):
        self.assertTrue(frame.shows_whole(1.0, 0.8, coverage=0.05, after_fit=False))

    def test_a_shot_where_a_face_comes_and_goes_is_not_empty(self):
        # A face in a fifth of the frames: someone is there, the detector
        # just lost them. Cropping blind is still the old behaviour here.
        self.assertFalse(frame.shows_whole(0.8, 6.0, coverage=0.6, after_fit=False))
        self.assertFalse(frame.shows_whole(0.8, 6.0, coverage=0.05, after_fit=True))


if __name__ == "__main__":
    unittest.main()
