# Commit a profile under the same advisory lock used by earlier plugin versions.
use strict;
use warnings;
use Fcntl qw(:flock);
use File::Temp qw(tempfile);
use JSON::PP qw(decode_json encode_json);

my ($dir) = @ARGV;
umask 0077;
my $request = decode_json(do { local $/; <STDIN> });
my $marker = "$dir/profile.json";
open(my $lock, '>>', "$dir/.lock") or exit 1;
flock($lock, LOCK_EX | LOCK_NB) or exit 3;
my $revision = '';
if (-e $marker) {
    open(my $in, '<', $marker) or exit 1;
    my $previous = decode_json(do { local $/; <$in> });
    $revision = $previous->{revision} // 'legacy';
}
exit 2 unless $revision eq $request->{revision};
my ($out, $temp) = tempfile('.profile-XXXXXXXX', DIR => $dir, UNLINK => 1);
print {$out} encode_json($request->{profile}) or exit 1;
close($out) or exit 1;
rename($temp, $marker) or exit 1;
